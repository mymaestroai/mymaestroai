'use strict';
// The feature guide's block in the lead's brief (lib/hub-map featureGuide option, lib/feature-guide briefLines): the head and the
// index, the "owner said no" marking, the New since line, and that no problem ever breaks the brief. lib/ is a throwaway install's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('feature-guide-brief-');
const { createHubMap } = require(path.join(ISO.lib, 'hub-map'));
const G = require(path.join(ISO.lib, 'feature-guide'));

const ROOT = path.join(__dirname, '..');
const feat = (id, over = {}) => ({
  id, name: `Thing ${id}`, summary: `Does the ${id} thing`, what: 'It does a thing.', when: 'When you need it.', cost: 'None.',
  defaults: { new: 'on', existing: 'off' }, where: ['desktop'], ask: 'Ask your Maestro: "Do it."', settings: [], tools: [], pages: [], modules: [],
  added: '2026-01-01', announce: false, ...over,
});
function fixture(features, { existing = true, state = null } = {}) {
  const dir = fs.mkdtempSync(path.join(ISO.root, 'fg-'));
  const file = path.join(dir, 'features.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, features }));
  const dataDir = path.join(dir, 'data'); fs.mkdirSync(dataDir);
  if (existing) fs.writeFileSync(path.join(dataDir, 'agents.json'), '[]');
  if (state) fs.writeFileSync(path.join(dataDir, 'feature-guide.json'), JSON.stringify(state));
  const store = G.createStore({ dataDir, features: () => features });
  return { file, dataDir, store };
}
function brief(featureGuide, isLead = (n) => n === 'owner') {
  const hm = createHubMap({
    root: ROOT, startedAt: new Date('2026-01-01T12:00:00Z'), gitInfo: 'abc1234 2026-01-01', version: '9.9.9',
    isLead, getSetting: (k, d) => d, auth: () => null, agents: async () => [{ name: 'owner', category: 'primary' }],
    nodeSecurity: () => null, zone: () => 'UTC', teamInfo: () => null, availableModels: () => [], featureGuide,
  }).init({ port: 8888, host: '127.0.0.1', exposed: () => false, setupNeeded: () => false });
  return (name = 'owner') => hm.briefFor(name);
}
const block = (t) => { const i = t.indexOf('Features you can offer'); return i < 0 ? null : t.slice(i); };

test('the lead\'s brief ends with the head and one index line per feature', async () => {
  const { file, store } = fixture([feat('alpha'), feat('beta')]);
  const t = await brief(() => G.briefLines({ file, store }))();
  const b = block(t).split('\n');
  assert.ok(t.trimEnd().endsWith('- Thing beta (beta): Does the beta thing'), 'after the existing lines');
  assert.ok(t.indexOf('The map, ') < t.indexOf('Features you can offer'));
  assert.equal(b.length, 3);
  assert.ok(b[0].startsWith('Features you can offer (feature_guide tool: get <id> for the full entry, search <words>; the readable list is docs/FEATURES.md).'));
  for (const s of ['answer from the guide in plain words', 'change_setting with the entry\'s settings', 'mention it once in one line', 'feature_guide mention <id> no and never offer it again']) assert.ok(b[0].includes(s), s);
  assert.equal(b[1], '- Thing alpha (alpha): Does the alpha thing');
  assert.ok(!t.includes('New since the last update'), 'nothing new on this install');
});

test('only a lead agent gets it, and the hubBrief switch still turns the whole brief off', async () => {
  const { file, store } = fixture([feat('alpha')]);
  const fg = () => G.briefLines({ file, store });
  assert.equal(await brief(fg)('worker'), '');
  const off = createHubMap({ root: ROOT, isLead: () => true, getSetting: (k, d) => (k === 'hubBrief' ? false : d), featureGuide: fg }).init({});
  assert.equal(await off.briefFor('owner'), '');
});

test('an entry the owner said no to stays in the index, marked, and the others are not', async () => {
  const features = [feat('alpha'), feat('beta')];
  const { file, store } = fixture(features);
  store.state();
  store.markMentioned('beta', 'no');
  store.markMentioned('alpha', 'yes');
  const b = block(await brief(() => G.briefLines({ file, store }))()).split('\n');
  assert.equal(b[1], '- Thing alpha (alpha): Does the alpha thing');
  assert.equal(b[2], '- Thing beta (beta): Does the beta thing (owner said no)');
});

test('the New since line names the announced features that were not told, and goes once told', async () => {
  const features = [feat('alpha'), feat('fresh', { name: 'Fresh trick', announce: true }), feat('newer', { name: 'Newer trick', announce: true })];
  const { file, store } = fixture(features, { existing: true });
  const lines = G.briefLines({ file, store });
  assert.equal(lines[lines.length - 1], 'New since the last update: Fresh trick, Newer trick. Tell the owner once, in plain words, at the start of your next reply to them, then call feature_guide told.');
  const t = await brief(() => G.briefLines({ file, store }))();
  assert.ok(t.trimEnd().endsWith('then call feature_guide told.'));
  store.markTold(['fresh']);
  assert.match(G.briefLines({ file, store }).pop(), /^New since the last update: Newer trick\. /);
  store.markTold(['newer']);
  assert.ok(!G.briefLines({ file, store }).pop().startsWith('New since'));
});

test('on a new install nothing is announced even when entries say announce', () => {
  const { file, store } = fixture([feat('alpha'), feat('fresh', { announce: true })], { existing: false });
  assert.ok(!G.briefLines({ file, store }).some((l) => l.startsWith('New since')));
});

test('a problem with the guide leaves the block out; the rest of the brief is untouched', async () => {
  const bad = fixture([feat('alpha')]);
  fs.writeFileSync(bad.file, '{ not json');
  for (const fg of [() => G.briefLines({ file: bad.file, store: bad.store }), () => { throw new Error('boom'); }, () => 'text', () => ['a\nb'], () => [1], () => null]) {
    const t = await brief(fg)();
    assert.ok(t.startsWith('\n\n---\n\n## THIS HUB'));
    assert.equal(block(t), null);
    assert.ok(t.includes('The map, '));
  }
});

test('the default is lazy and reads the install\'s own templates/features.json and data/', async () => {
  const hm = () => createHubMap({ root: ROOT, isLead: () => true, getSetting: (k, d) => d, nodeSecurity: () => null, zone: () => 'UTC', teamInfo: () => null, availableModels: () => [] }).init({});
  assert.equal(block(await hm().briefFor('owner')), null, 'no templates/features.json in this install: no block, no error');
  fs.mkdirSync(path.join(ISO.inst, 'templates'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'templates', 'features.json'), path.join(ISO.inst, 'templates', 'features.json'));
  const t = await hm().briefFor('owner');
  assert.ok(block(t).includes('- Backups (backups): '));
  assert.ok(fs.existsSync(path.join(ISO.data, 'feature-guide.json')), 'seeded in the install\'s data/');
});
