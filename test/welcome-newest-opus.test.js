'use strict';
// The Meet Maestro step's preselected Claude model: the newest versioned Opus in the discovered list (plain name on the
// page), never a hard-coded id; 'claude-sdk/default' when the list has no versioned Opus.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWelcome, newestOpus } = require('../lib/welcome');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'welcome-')); }
function fakeSettings(init = {}) {
  const s = { providers: {}, ...init };
  return {
    get: () => s,
    hasAnyApiKey: () => Object.values(s.providers).some(p => p && p.apiKey),
    getProviderKey: (p) => (s.providers[p] && s.providers[p].apiKey) || '',
    getProviderUrl: () => '',
    updateSettings: (patch) => { if (patch.providers) for (const [k, v] of Object.entries(patch.providers)) s.providers[k] = { ...(s.providers[k] || {}), ...v }; for (const [k, v] of Object.entries(patch)) if (k !== 'providers') s[k] = v; },
    _s: s,
  };
}
const noClaude = { hasSdkCredentials: () => false };

test('newestOpus: the newest versioned Opus, by version, whatever the list order; null when there is none', () => {
  const list = ['claude-sdk/default', 'claude-sdk/claude-opus-4-8', 'claude-sdk/claude-opus-5-5', 'claude-sdk/claude-opus-5', 'claude-sdk/claude-sonnet-5-5'];
  assert.strictEqual(newestOpus(list), 'claude-sdk/claude-opus-5-5');
  assert.strictEqual(newestOpus([...list].reverse()), 'claude-sdk/claude-opus-5-5');
  assert.strictEqual(newestOpus(['claude-sdk/claude-opus-4-20250514', 'claude-sdk/claude-opus-4-8']), 'claude-sdk/claude-opus-4-8', 'a date suffix is not a version');
  assert.strictEqual(newestOpus(['claude-sdk/claude-opus-5-5[1m]', 'claude-sdk/claude-opus-5']), 'claude-sdk/claude-opus-5', 'a dirty id is not a version');
  assert.strictEqual(newestOpus(['claude-sdk/default', 'claude-sdk/opus', 'claude-sdk/sonnet']), null, 'no versioned Opus: the caller keeps its own default');
  assert.strictEqual(newestOpus([]), null);
  assert.strictEqual(newestOpus(undefined), null);
});

test('the page names the Claude models plainly (Opus 5.5, Sonnet 5) and shows the id otherwise', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'welcome.html'), 'utf8');
  const start = page.indexOf('function modelName(id) {');
  assert.ok(start !== -1, 'modelName is on the page');
  const end = page.indexOf('\n  }\n', start);
  assert.ok(end !== -1, 'modelName closes');
  const modelName = new Function(page.slice(start, end + 5) + '\nreturn modelName;')();   // through the closing \n  }\n
  assert.strictEqual(modelName('claude-sdk/claude-opus-5-5'), 'Opus 5.5');
  assert.strictEqual(modelName('claude-sdk/claude-sonnet-5'), 'Sonnet 5');
  assert.strictEqual(modelName('claude-sdk/claude-haiku-5-5'), 'Haiku 5.5');
  assert.strictEqual(modelName('claude-sdk/default'), 'claude-sdk/default');
  assert.strictEqual(modelName('codex-cli/gpt-6.2-sol'), 'codex-cli/gpt-6.2-sol');
  assert.ok(page.includes('o.textContent = modelName(m)'), 'the offer list shows plain names');
  assert.ok(page.includes('o.textContent = modelName(model)'), 'a model added on top shows its plain name');
});

test('checkClaude end to end: suggested is the newest versioned Opus, else claude-sdk/default', async () => {
  const sdk = { query: () => (async function* () { yield { type: 'result', is_error: false, result: 'OK' }; })() };
  const sdkLoader = { loadSdk: async () => sdk, cliOptions: () => ({}) };
  // deps mirror the claudeWelcome stand-in in welcome.test.js: a throwaway data folder, never the real data/
  const w1 = createWelcome({ dataDir: tmp(), env: {}, settings: fakeSettings(), claudeAuth: noClaude, sdkLoader, clientEnv: (e) => e, sdkModels: async () => [{ id: 'default' }, { id: 'claude-opus-4-8' }, { id: 'claude-opus-5-5' }, { id: 'claude-opus-5' }, { id: 'claude-sonnet-5-5' }], runDiscovery: () => {} });
  const r1 = await w1.checkClaude({ timeoutMs: 5000 });
  assert.strictEqual(r1.ok, true, JSON.stringify(r1));
  assert.strictEqual(r1.suggested, 'claude-sdk/claude-opus-5-5', 'the newest versioned Opus is suggested');
  const w2 = createWelcome({ dataDir: tmp(), env: {}, settings: fakeSettings(), claudeAuth: noClaude, sdkLoader, clientEnv: (e) => e, sdkModels: async () => [{ id: 'default' }, { id: 'sonnet' }], runDiscovery: () => {} });
  const r2 = await w2.checkClaude({ timeoutMs: 5000 });
  assert.strictEqual(r2.ok, true, JSON.stringify(r2));
  assert.strictEqual(r2.suggested, 'claude-sdk/default', 'no versioned Opus: today\'s behaviour keeps the default');
});
