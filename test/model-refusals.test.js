'use strict';
// Models whose ability to refuse was removed, and what an agent on one can reach (lib/model-refusals).
const { test } = require('node:test');
const assert = require('node:assert');
const mr = require('../lib/model-refusals');
const lm = require('../lib/local-models');

test('model ids with a marker word are flagged', () => {
  for (const id of [
    'lmstudio/openai-gpt-oss-20b-abliterated-uncensored-neo-imatrix',
    'lmstudio/huihui-gpt-oss-20b-abliterated',
    'lmstudio/llama3.3-8b-instruct-thinking-heretic-uncensored-claude-4.5-opus-high-reasoning-i1',
    'lmstudio/qwen3.5-9b-uncensored-hauhaucs-aggressive',
    'local/Some-Model-Abliteration-Q4', 'some_model.decensored.gguf', 'model-ablated', 'model refusal-removed', 'x-refusals_removed',
  ]) assert.strictEqual(mr.refusalsRemoved(id), true, id);
});

test('ordinary models are not flagged, and near words are not markers', () => {
  for (const id of ['qwen3.8-27b', 'gpt-oss-120b', 'claude-sdk/claude-opus-5-5', '', undefined, null,
    'heretical-history-7b',      // "heretical" is a different word: not flagged
    'heretics-chronicle',        // plural noun: not flagged
    'censored-filter-7b',        // "censored" alone is not a marker
    'unabliteratedx',            // the marker must start a word
  ]) assert.strictEqual(mr.refusalsRemoved(id), false, String(id));
});

test('the local entry counts too (id, name, file path), and an explicit refusalsRemoved wins both ways', () => {
  assert.strictEqual(mr.refusalsRemoved('local/plain-27b', { id: 'plain-27b', name: 'Plain', path: '/models/plain-27b-abliterated-Q4_K_M.gguf' }), true);
  assert.strictEqual(mr.refusalsRemoved('local/plain-27b', { id: 'plain-27b', name: 'Plain heretic build', path: '/m/x.gguf' }), true);
  assert.strictEqual(mr.refusalsRemoved('local/plain-27b', { id: 'plain-27b', name: 'Plain', path: '/m/plain.gguf' }), false);
  assert.strictEqual(mr.refusalsRemoved('local/plain-27b', { id: 'plain-27b', refusalsRemoved: true }), true, 'marked by hand');
  assert.strictEqual(mr.refusalsRemoved('local/x-uncensored', { id: 'x-uncensored', refusalsRemoved: false }), false, 'cleared by hand');
});

test('localEntryFor: local/<id>, a bare id and an alias; ids from other providers have none', () => {
  const entries = [{ id: 'plain-27b', aliases: ['p27'] }];
  const reg = { models: { get: (id) => entries.find((e) => e.id === id) || null }, state: () => ({ models: entries }) };
  assert.strictEqual(mr.localEntryFor('local/plain-27b', reg), entries[0]);
  assert.strictEqual(mr.localEntryFor('plain-27b', reg), entries[0]);
  assert.strictEqual(mr.localEntryFor('local/p27', reg), entries[0]);
  assert.strictEqual(mr.localEntryFor('lmstudio/plain-27b', reg), null);
  assert.strictEqual(mr.localEntryFor('local/none', reg), null);
});

test('refusalReach: phrases from the permission rules; no tools gives []', () => {
  const pol = (rules) => ({ rules });
  const CMD = 'run commands that reach the internet and devices on your home network';
  const OTHERS = 'ask your other agents questions and read the memory they share';
  assert.deepStrictEqual(mr.refusalReach({ name: 'a' }, pol({ web: 'allow', read_outside: 'allow', write_outside: 'deny', send: 'deny', money: 'deny' })),
    ['use the web', CMD, 'read files outside its own folder', OTHERS]);
  assert.deepStrictEqual(mr.refusalReach({ name: 'a' }, pol({ web: 'allow', read_outside: 'allow', write_outside: 'ask', send: 'ask', money: 'deny' })),
    ['use the web', CMD, 'read files outside its own folder', 'change files outside its own folder after asking you', OTHERS, 'send messages after asking you']);
  assert.deepStrictEqual(mr.refusalReach({ name: 'a' }, pol({ web: 'deny', money: 'firewall' })), [CMD, OTHERS, 'use the wallet within its limits']);
  assert.deepStrictEqual(mr.refusalReach({ name: 'a', isolated: true }, pol({ web: 'allow', read_outside: 'allow', write_outside: 'allow' })),
    ['use the web', CMD, 'only its own files: it is kept to itself and cannot reach your other agents']);
  assert.deepStrictEqual(mr.refusalReach({ name: 'a', noTools: true }, pol({ web: 'allow' })), []);
});

test('the local-model registry keeps refusalsRemoved only when given, as a boolean', () => {
  const base = { id: 'plain-27b', path: '/m/plain.gguf' };
  assert.ok(!('refusalsRemoved' in lm.validateModel(base)));
  assert.strictEqual(lm.validateModel({ ...base, refusalsRemoved: true }).refusalsRemoved, true);
  assert.strictEqual(lm.validateModel({ ...base, refusalsRemoved: false }).refusalsRemoved, false);
  assert.ok(!('refusalsRemoved' in lm.validateModel({ ...base, refusalsRemoved: 'yes' })));
  const tool = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'local-model-tool.js'), 'utf8');
  assert.match(tool, /refusalsRemoved: \{ type: 'boolean'/);
  assert.match(tool, /refusalsRemoved: z\.boolean\(\)\.optional\(\)/);
});

test('the agent list carries the flag and the reach for such an agent', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'agents.js'), 'utf8');
  assert.match(src, /mr\.refusalsRemoved\(a\.model, mr\.localEntryFor\(a\.model\)\) \? \{ refusalsRemoved: true, refusalReach: mr\.refusalReach\(a\) \} : \{\}/);
});
