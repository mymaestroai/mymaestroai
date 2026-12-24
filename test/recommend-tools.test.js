'use strict';
// recommend + recommend_why on every approval-card tool (design section 4): the schemas on both tool paths (JSON schema for the gateway,
// zod for the Claude client), the one sentence in each description, and where the two arguments are required (exactly where the tool
// already requires a reason). The cards they raise are in recommend-tools-cards.test.js.
// lib/ comes from a throwaway install (test/helpers/isolated-install.js): nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('rec-tools-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json'] });
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel Bright', category: 'specialist', owner: admin.id },
]));
const sdk = L('sdk-chat');
const args = L('recommend-args');
const S = sdk.__settingsTool;
const { pendingQuestions } = sdk.__askUser;
after(() => { pendingQuestions.clear(); });

const SENTENCE = 'Give your honest recommendation in recommend and recommend_why, in plain words; say no (or Not now) when leaving it is the better choice.';
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
function fakeRes() { return { chunks: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } }; }

// each tool: its JSON schema object, its description, and whether recommend is required (exactly where reason is)
const TOOLS = () => {
  const mail = L('agent-mail/tools').toolSpecs(() => ({})).find((s) => s.name === 'mail_send');
  return [
    { name: 'change_setting', params: L('settings-tool').PARAMETERS, description: L('settings-tool').TOOL.description, enum: ['yes', 'no'] },
    { name: 'local_model', params: L('local-model-tool').PARAMETERS, description: L('local-model-tool').TOOL.description, enum: ['yes', 'no'] },
    { name: 'disk_space', params: L('disk-space-tool').TOOL.parameters, description: L('disk-space-tool').TOOL.description, enum: ['yes', 'no'] },
    { name: 'addon_setup', params: L('addon-setup-tool').TOOL.parameters, description: L('addon-setup-tool').TOOL.description, enum: ['yes', 'no'] },
    { name: 'net_share', params: L('net/share-tool').TOOL.parameters, description: L('net/share-tool').TOOL.description, enum: ['yes', 'no'] },
    { name: 'connector_access', params: L('connector-access').TOOL.parameters, description: L('connector-access').TOOL.description, enum: ['yes', 'no'] },
    { name: 'model_offer', params: L('model-offer-switch').TOOL.parameters, description: L('model-offer-switch').TOOL.description, enum: ['yes', 'no'] },
    { name: 'team_set', params: L('team-plan').SET_TOOL.parameters, description: L('team-plan').SET_TOOL.description, enum: ['yes', 'no'], required: true },
    { name: 'team_plan', params: L('team-plan').PLAN_TOOL.parameters, description: L('team-plan').PLAN_TOOL.description, enum: ['Do it', 'Change something', 'Not now'] },
    { name: 'mail_send', params: mail.parameters, description: mail.description, enum: ['yes', 'no'] },
  ];
};

test('every card tool: recommend and recommend_why in the JSON schema, the plain-words sentence in the description, required exactly where reason is', () => {
  for (const t of TOOLS()) {
    const p = t.params.properties;
    assert.ok(p.recommend && p.recommend_why, `${t.name}: both arguments`);
    assert.equal(p.recommend.type, 'string', t.name);
    assert.deepEqual(p.recommend.enum, t.enum, `${t.name}: recommend values`);
    assert.equal(p.recommend_why.type, 'string', t.name);
    assert.match(p.recommend_why.description, /200 characters/, t.name);
    assert.ok(t.description.includes(SENTENCE), `${t.name}: description sentence`);
    const req = t.params.required || [];
    assert.equal(req.includes('recommend'), !!t.required, `${t.name}: recommend required only where reason is`);
    assert.equal(req.includes('recommend_why'), !!t.required, `${t.name}: recommend_why`);
    // reason is in required[] exactly where recommend is
    assert.equal(req.includes('reason'), !!t.required, `${t.name}: reason required matches`);
  }
  assert.equal(args.SENTENCE, SENTENCE);
});

test('behaviour_change keeps its review use of recommend (on / off) and adds yes / no for the on and off cards', () => {
  const T = L('behaviour-switch').TOOL;
  assert.deepEqual(T.parameters.properties.recommend.enum, ['on', 'off', 'yes', 'no']);
  assert.ok(T.parameters.properties.recommend_why);
  assert.ok(T.description.includes(SENTENCE));
  assert.deepEqual(T.parameters.required, ['action'], 'the card recommendation is optional: the stored one is used when none is given');
});

test('deep_research keeps recommend quick | thorough and gains recommend_why (optional)', () => {
  const T = L('research').TOOL;
  assert.deepEqual(T.parameters.properties.recommend.enum, ['quick', 'thorough']);
  assert.equal(T.parameters.properties.recommend_why.type, 'string');
  assert.deepEqual(T.parameters.required, ['action']);
  assert.ok(T.description.includes('give your honest recommendation in recommend (quick or thorough)'));
});

test('ask_user: recommend and recommend_why in the gateway schema and the description; both required (reason is)', () => {
  const t = sdk.__forOwner.getWorkspaceTools('hazel', fakeRes(), 0, false, null).find((x) => x.name === 'ask_user');
  assert.ok(t, 'ask_user is listed');
  assert.ok(t.parameters.properties.recommend && t.parameters.properties.recommend_why);
  assert.deepEqual(t.parameters.required, ['question', 'reason', 'recommend', 'recommend_why']);
  assert.ok(t.description.includes(SENTENCE));
  assert.match(t.parameters.properties.recommend.description, /ONE of your options/);
});

test('the Claude client path: the zod shape of every card tool carries both arguments, optional unless the tool requires them', async () => {
  const R = (shape, name, required) => {
    assert.ok(shape.recommend && shape.recommend_why, `${name}: both arguments`);
    assert.equal(shape.recommend.isOptional(), !required, `${name}: recommend optional=${!required}`);
    assert.equal(shape.recommend_why.isOptional(), !required, `${name}: recommend_why optional=${!required}`);
  };
  R(L('settings-tool').zodShape(z), 'change_setting');
  R(L('local-model-tool').zodShape(z), 'local_model');
  R(L('disk-space-tool').zodShape(z), 'disk_space');
  R(L('addon-setup-tool').zodShape(z), 'addon_setup');
  R(sdk.__teamPlan.netShareZodShape(z, L('net/share-tool').TOOL), 'net_share');
  R(L('agent-mail/tools').toolSpecs(() => ({})).find((s) => s.name === 'mail_send').zod(z), 'mail_send');
  // the hub's own tool list for the lead in an owner turn: the hand-written shapes of sdk-chat
  S.turnRegistry.set('maestro', { turnId: 'rt-1', origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, abortController: new AbortController() });
  sdk.__teamPlan.ownerTurnAgents.add('maestro');
  const bcMod = L('behaviour-changes'); const realIsOn = bcMod.isOn;
  bcMod.isOn = (id) => id === 'deep-research' || realIsOn(id);   // deep research is a switched-off change: offered here
  try {
    const server = await S.buildHubMcpServer('maestro', fakeRes(), sdkStub, { consultationDepth: 0 });
    const by = (n) => server.tools.find((t) => t.name === n);
    for (const [n, req] of [['connector_access', false], ['model_offer', false], ['team_plan', false], ['team_set', true], ['behaviour_change', false], ['ask_user', true], ['deep_research', false]]) {
      const t = by(n);
      assert.ok(t, `${n} is listed`);
      assert.ok(t.shape.recommend && t.shape.recommend_why, `${n}: both arguments`);
      assert.equal(t.shape.recommend.isOptional(), !req, `${n}: recommend optional=${!req}`);
      assert.equal(t.shape.recommend_why.isOptional(), !req, `${n}: recommend_why optional=${!req}`);
      assert.ok(n === 'deep_research'
        ? t.description.includes('give your honest recommendation in recommend (quick or thorough)')
        : t.description.includes(SENTENCE), `${n}: description sentence`);
    }
    assert.ok(by('behaviour_change').shape.recommend.safeParse('yes').success && by('behaviour_change').shape.recommend.safeParse('on').success);
    assert.ok(by('deep_research').shape.recommend.safeParse('thorough').success && !by('deep_research').shape.recommend.safeParse('yes').success);
    assert.ok(!by('connector_access').shape.recommend.safeParse('maybe').success, 'only yes or no');
    assert.ok(by('team_plan').shape.recommend.safeParse('Not now').success && !by('team_plan').shape.recommend.safeParse('yes').success);
  } finally {
    bcMod.isOn = realIsOn;
    sdk.__teamPlan.ownerTurnAgents.delete('maestro'); S.turnRegistry.delete('maestro');
  }
});

test('the shared helper: one sentence once, the arguments added to a schema, required only when asked', () => {
  assert.equal(args.withSentence('Does a thing.'), `Does a thing. ${SENTENCE}`);
  assert.equal(args.withSentence(`Does a thing. ${SENTENCE}`), `Does a thing. ${SENTENCE}`);
  const p = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  args.addTo(p, args.yesNoProps(), true);
  assert.deepEqual(p.required, ['a', 'recommend', 'recommend_why']);
  assert.equal(args.forCard({}, { yes: 'Confirm', no: 'Cancel', options: ['Confirm', 'Cancel'] }), null);
  assert.equal(args.forCard({ recommend: 'maybe' }, { yes: 'Confirm', no: 'Cancel', options: ['Confirm', 'Cancel'] }), null, 'anything but yes or no is no recommendation');
  assert.equal(args.forChoice({ recommend: 'Not now' }, ['Do it', 'Change something', 'Not now']).choice, 'Not now');
  assert.equal(args.forChoice({ recommend: 'Other' }, ['Do it', 'Not now']), null);
});
