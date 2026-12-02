'use strict';
// The feature_guide tool: its four actions (lib/feature-guide-tool), and who is offered it (lib/sdk-chat featureGuideOffered, both tool
// paths): the lead only, in any turn of its own, never a worker, a consultation or a net turn. lib/ comes from a throwaway install.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('feature-guide-tool-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'zz_lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_other', display: 'Other', category: 'primary', model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_builder', display: 'Builder', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
const sdkChat = L('sdk-chat');
const T = L('feature-guide-tool');
const G = L('feature-guide');
const { buildHubMcpServer } = sdkChat.__askUser;
const { turnRegistry, setTestStreamer } = sdkChat.__turn;
const FG = sdkChat.__teamPlan;
L('agents').getAgentsSync(true);
after(() => { setTestStreamer(null); });

const feat = (id, over = {}) => ({
  id, name: `Thing ${id}`, summary: `Does the ${id} thing`, what: `It does the ${id} thing.`, when: 'When you need it.', cost: 'None.',
  defaults: { new: 'on', existing: 'off' }, where: ['desktop'], ask: 'Ask your Maestro: "Do it."', settings: [], tools: [], pages: [], modules: [],
  added: '2026-01-01', announce: false, ...over,
});
const FEATURES = [feat('alpha', { settings: ['OPT-0001'], summary: 'Keeps a copy of your chats' }), feat('beta', { announce: true }), feat('gamma', { announce: true })];
function tool() {
  const dataDir = fs.mkdtempSync(path.join(ISO.root, 'fgt-'));
  fs.writeFileSync(path.join(dataDir, 'agents.json'), '[]');
  const store = G.createStore({ dataDir, features: () => FEATURES, now: () => new Date('2026-12-02T10:00:00Z') });
  return { store, run: (a) => T.createFeatureGuideTool({ features: () => FEATURES, store: () => store, records: () => [{ id: 'OPT-0001', name: 'Copy time' }] }).run(a) };
}

test('get: the full entry, with record names for its settings', () => {
  const { run } = tool();
  const t = run({ action: 'get', id: 'alpha' });
  assert.ok(t.startsWith('Thing alpha (alpha)'));
  assert.ok(t.includes('OPT-0001 Copy time'));
  assert.ok(t.includes('Ask: Ask your Maestro: "Do it."'));
});

test('get with an unknown id: a plain error with up to 3 suggestions', () => {
  const { run } = tool();
  const t = run({ action: 'get', id: 'copy' });
  assert.match(t, /^No feature has the id "copy"\. Did you mean: alpha \(Thing alpha\)\?$/);
  const many = T.createFeatureGuideTool({ features: () => Array.from({ length: 6 }, (_, i) => feat(`widget-${i}`)), store: () => null });
  assert.equal((many.run({ action: 'get', id: 'widget' }).match(/widget-\d \(/g) || []).length, 3);
  assert.match(run({ action: 'get', id: 'zzzqq' }), /Use search to look by words\.$/);
  assert.match(run({ action: 'get' }), /^No feature has the id ""/);
});

test('search: id: name: summary lines, up to 8, and a plain answer for no match', () => {
  const { run } = tool();
  assert.equal(run({ action: 'search', query: 'copy' }), 'alpha: Thing alpha: Keeps a copy of your chats');
  assert.equal(run({ action: 'search', query: 'zzzqq' }), 'No feature matches those words.');
  const many = T.createFeatureGuideTool({ features: () => Array.from({ length: 20 }, (_, i) => feat(`widget-${i}`)), store: () => null });
  assert.equal(many.run({ action: 'search', query: 'widget' }).split('\n').length, 8);
});

test('mention: records the answer; the brief marks a no', () => {
  const { run, store } = tool();
  assert.equal(run({ action: 'mention', id: 'alpha', answer: 'no' }), 'Noted: alpha will not be offered again.');
  assert.equal(store.state().mentioned.alpha.answer, 'no');
  assert.equal(run({ action: 'mention', id: 'beta', answer: 'yes' }), 'Noted: the owner said yes to beta.');
  assert.equal(run({ action: 'mention', id: 'nope', answer: 'no' }), 'No feature has the id "nope".');
  assert.equal(run({ action: 'mention', id: 'alpha' }), 'Answer must be no or yes.');
  assert.equal(run({ action: 'mention', id: 'alpha', answer: 'maybe' }), 'Answer must be no or yes.');
});

test('told: the ids given, or all the new ones; unknown ids are ignored', () => {
  const { run, store } = tool();
  assert.equal(run({ action: 'told', ids: ['beta', 'zzz'] }), 'Noted: the owner was told about beta.');
  assert.deepEqual(Object.keys(store.state().told), ['beta']);
  assert.equal(run({ action: 'told', ids: ['zzz'] }), 'Nothing new to mark.');
  // an existing install: beta and gamma are new, told with no ids marks both
  const dataDir = fs.mkdtempSync(path.join(ISO.root, 'fgt-'));
  fs.writeFileSync(path.join(dataDir, 'agents.json'), '[]');
  const st = G.createStore({ dataDir, features: () => FEATURES });
  const t = T.createFeatureGuideTool({ features: () => FEATURES, store: () => st });
  assert.equal(t.run({ action: 'told' }), 'Noted: the owner was told about beta, gamma.');
  assert.deepEqual(Object.keys(st.state().told).sort(), ['beta', 'gamma']);
  assert.equal(t.run({ action: 'told' }), 'Nothing new to mark.');
});

test('it never throws and never says more than a plain sentence', () => {
  const broken = T.createFeatureGuideTool({ features: () => { throw new Error('secret path /x/y'); }, store: () => null });
  for (const a of [{ action: 'get', id: 'a' }, { action: 'search', query: 'a' }, { action: 'told' }, { action: 'mention', id: 'a', answer: 'no' }]) assert.equal(broken.run(a), "The feature guide can't be read right now.");
  const { run } = tool();
  assert.equal(run({ action: 'frobnicate' }), 'Action must be get, search, mention or told.');
  assert.equal(run(null), 'Action must be get, search, mention or told.');
  const noStore = T.createFeatureGuideTool({ features: () => FEATURES, store: () => { throw new Error('boom'); } });
  assert.equal(noStore.run({ action: 'told' }), "The feature guide can't be used right now.");
  const bad = tool(); fs.writeFileSync(bad.store.file, '{ nope');
  assert.equal(bad.run({ action: 'mention', id: 'alpha', answer: 'no' }), "Couldn't read the feature guide's notes.");
});

// ── who is offered it ──
const fakeRes = () => ({ writableEnded: false, destroyed: false, on() {}, write() { return true; } });
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
const claudeNames = async (agent, depth = 0) => (await buildHubMcpServer(agent, fakeRes(), sdkStub, { consultationDepth: depth })).tools.map((t) => t.name);
const gatewayNames = (agent, depth = 0) => sdkChat.__forOwner.getWorkspaceTools(agent, fakeRes(), depth).map((t) => t.name);

test('offered to the lead in any of its own turns, on both tool paths, and nowhere else', async () => {
  for (const names of [claudeNames, gatewayNames]) {
    assert.ok((await names('zz_lead')).includes('feature_guide'), `${names.name}: the lead, no turn running`);
    assert.ok(!(await names('zz_lead', 1)).includes('feature_guide'), `${names.name}: not in a consultation`);
    assert.ok(!(await names('zz_other')).includes('feature_guide'), `${names.name}: not for another agent`);
    assert.ok(!(await names('zz_builder')).includes('feature_guide'), `${names.name}: not for a worker agent`);
  }
  // in a person-typed turn, a hub-started turn (a schedule) and an owner turn alike
  for (const origin of [undefined, { kind: 'user' }, { kind: 'schedule', by: 'hub' }]) {
    turnRegistry.set('zz_lead', { turnId: 'zz-t1', origin, personKey: 'owner', abortController: new AbortController(), startedAt: new Date().toISOString() });
    try { assert.ok(FG.featureGuideOffered('zz_lead', 0), JSON.stringify(origin)); } finally { turnRegistry.delete('zz_lead'); }
  }
  const sdkTool = (await buildHubMcpServer('zz_lead', fakeRes(), sdkStub, {})).tools.find((t) => t.name === 'feature_guide');
  assert.deepEqual(Object.keys(sdkTool.shape), ['action', 'id', 'query', 'answer', 'ids']);
});

test('never for a temporary worker, a net turn, a consultation or a consult reply', async () => {
  const tw = L('temporal-workers');
  const worker = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/claude-sonnet-5-5' });
  const netTurn = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/claude-sonnet-5-5', kind: 'module-turn', moduleTurn: { moduleId: 'x', tools: [] }, net: { link: 'l' } });
  try {
    for (const v of [worker, netTurn]) {
      assert.equal(FG.featureGuideOffered(v.id, 0), false, v.id);
      assert.ok(!(await claudeNames(v.id)).includes('feature_guide'));
      assert.ok(!gatewayNames(v.id).includes('feature_guide'));
    }
  } finally { tw.releaseVirtual(worker.id); tw.releaseVirtual(netTurn.id); }
  for (const origin of [{ kind: 'net' }, { kind: 'consultation', from: 'zz_other' }, { kind: 'consult_reply' }]) {
    turnRegistry.set('zz_lead', { turnId: 'zz-t2', origin, abortController: new AbortController(), startedAt: new Date().toISOString() });
    try {
      assert.equal(FG.featureGuideOffered('zz_lead', 0), false, origin.kind);
      assert.ok(!(await claudeNames('zz_lead')).includes('feature_guide'), origin.kind);
    } finally { turnRegistry.delete('zz_lead'); }
  }
  turnRegistry.set('zz_lead', { turnId: 'zz-t3', net: { link: 'l' }, abortController: new AbortController(), startedAt: new Date().toISOString() });
  try { assert.equal(FG.featureGuideOffered('zz_lead', 0), false); } finally { turnRegistry.delete('zz_lead'); }
});

test('the call re-checks the offer: refused for another agent, an ended turn or a different turn; the lead gets the guide', async () => {
  const REFUSED = 'This is only available to the lead agent in its own turn.';
  assert.equal(await FG.runFeatureGuide('zz_other', { action: 'search', query: 'x' }, 0, null), REFUSED);
  assert.equal(await FG.runFeatureGuide('zz_lead', { action: 'search', query: 'x' }, 1, null), REFUSED);
  const ac = new AbortController(); ac.abort();
  assert.equal(await FG.runFeatureGuide('zz_lead', { action: 'search', query: 'x' }, 0, ac.signal), REFUSED);
  const built = { turnId: 'a' };
  turnRegistry.set('zz_lead', { turnId: 'b', abortController: new AbortController(), startedAt: new Date().toISOString() });
  try { assert.equal(await FG.runFeatureGuide('zz_lead', { action: 'search', query: 'x' }, 0, null, built), REFUSED); } finally { turnRegistry.delete('zz_lead'); }
  fs.mkdirSync(path.join(ISO.inst, 'templates'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'templates', 'features.json'), path.join(ISO.inst, 'templates', 'features.json'));
  assert.match(await FG.runFeatureGuide('zz_lead', { action: 'search', query: 'backups' }, 0, null), /^backups: Backups: /);
  assert.equal(await FG.runFeatureGuide('zz_lead', { action: 'bogus' }, 0, null), 'Action must be get, search, mention or told.');
});

test('it is registered on both tool paths and classified as the guide\'s own notes', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /name: featureGuideToolLib\.TOOL\.name[^\n]*runFeatureGuide\(agentName, args, consultationDepth, signal/);
  assert.match(src, /sdk\.tool\(featureGuideToolLib\.TOOL\.name/);
  const policy = L('tool-policy');
  const c = policy.classifyTool ? policy.classifyTool({ tool: 'mcp__agent-hub__feature_guide', input: {}, agentName: 'zz_lead' }) : null;
  if (c) assert.equal(c.cls, 'write_inside');
  assert.match(fs.readFileSync(path.join(ISO.lib, 'tool-policy.js'), 'utf8'), /HUB_WRITE_INSIDE = new Set\([^)]*'feature_guide'/);
});

test('the tool never touches a setting: its source reaches only the guide and its own notes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'feature-guide-tool.js'), 'utf8');
  assert.ok(!/settings-apply|setSetting|settings-journal|require\('\.\/settings'\)/.test(src));
});
