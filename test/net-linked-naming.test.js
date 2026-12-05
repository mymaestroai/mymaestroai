'use strict';
// spawn_workers: a lead picks a model shared by a linked install by name, like a local one (lib/temporal-workers resolveModel,
// curateCatalog, describeCatalog). A fake links list stands in for the links store: no network, no data folder, no model.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-naming-iso-');
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');
const TW = lib('temporal-workers');

const LK1 = 'lk-6fb9da798e24c0ae';
const LK2 = 'lk-0123456789abcdef';
const A = `linked/${LK1}/local/qwen3.8-27b`;
const B = `linked/${LK2}/local/qwen3.8-27b`;
const ONLY = `linked/${LK1}/ninfer/llama-8b`;
const LOCAL = 'local/qwen3.8-27b';

test.beforeEach(() => {
  LM._setDeps({
    messenger: () => null,
    links: () => [
      { id: LK1, name: 'Workshop', peerName: 'Workshop Maestro', state: 'active' },
      { id: LK2, name: 'Garage', peerName: 'Garage Maestro', state: 'active' },
    ],
  });
});
test.after(() => LM._setDeps({}));

test('exact id and case-insensitive id resolve as before', () => {
  const avail = [LOCAL, A, 'openai/gpt-5.4'];
  assert.deepStrictEqual(TW.resolveModel(A, avail), { model: A });
  assert.deepStrictEqual(TW.resolveModel('OPENAI/GPT-5.4', avail), { model: 'openai/gpt-5.4' });
});

test('the display name of a shared model resolves, case-insensitively', () => {
  const avail = [LOCAL, A, B];
  assert.deepStrictEqual(TW.resolveModel('qwen3.8-27b on Workshop Maestro', avail), { model: A });
  assert.deepStrictEqual(TW.resolveModel('QWEN3.8-27B ON garage maestro', avail), { model: B });
});

test('a bare name prefers this computer\'s model over shared ones', () => {
  assert.deepStrictEqual(TW.resolveModel('qwen3.8-27b', [A, LOCAL, B]), { model: LOCAL });
});

test('a bare name that only one shared model carries resolves to it', () => {
  assert.deepStrictEqual(TW.resolveModel('llama-8b', [LOCAL, ONLY]), { model: ONLY });
});

test('a bare name carried by several shared models only is ambiguous, naming display names and ids', () => {
  const r = TW.resolveModel('qwen3.8-27b', [A, B, 'openai/gpt-5.4']);
  assert.ok(r.error, 'an error');
  assert.match(r.error, /ambiguous/);
  assert.ok(r.error.includes('qwen3.8-27b on Workshop Maestro') && r.error.includes('qwen3.8-27b on Garage Maestro'), r.error);
  assert.ok(r.error.includes(A) && r.error.includes(B), r.error);
});

test('did-you-mean suggestions also consider display names', () => {
  const r = TW.resolveModel('on Workshop', [A, 'openai/gpt-5.4']);
  assert.ok(r.error && /Did you mean: .*qwen3\.8-27b on Workshop Maestro/.test(r.error), r.error);
  const r2 = TW.resolveModel('nothing-like-it', [A]);
  assert.ok(r2.error && !/Did you mean/.test(r2.error));
});

test('non-linked behaviour is unchanged (ambiguous suffix among cloud ids)', () => {
  const r = TW.resolveModel('gpt-5.4', ['openai/gpt-5.4', 'openrouter/gpt-5.4']);
  assert.match(r.error, /ambiguous: openai\/gpt-5\.4, openrouter\/gpt-5\.4/);
});

test('the catalogue keeps the complete linked list: no noise filter (instruct, preview, dated ids) and no cap', () => {
  const ids = [`linked/${LK1}/local/qwen-instruct`, `linked/${LK1}/local/model-preview`, `linked/${LK1}/local/model-2026-01-02`, `linked/${LK1}/local/vision-x`];
  for (let i = 1; i <= 12; i++) ids.push(`linked/${LK1}/local/model-${i}`);
  const got = TW.curateCatalog(ids, {}).filter((c) => c.provider === 'linked').map((c) => c.id);
  assert.strictEqual(got.length, ids.length);
  for (const id of ids) assert.ok(got.includes(id), `${id} is kept`);
  // a cloud provider is still filtered
  const cloud = TW.curateCatalog(['openai/gpt-5.4', 'openai/gpt-5.4-instruct'], {}).map((c) => c.id);
  assert.ok(!cloud.includes('openai/gpt-5.4-instruct'));
});

test('the catalogue shows display names for shared models and keeps all six of them', () => {
  const ids = [];
  for (let i = 1; i <= 6; i++) ids.push(`linked/${LK1}/local/model-${i}`);
  const cat = TW.curateCatalog(ids, {});
  assert.strictEqual(cat.filter((c) => c.provider === 'linked').length, 6);
  const text = TW.describeCatalog(TW.curateCatalog([A, 'openai/gpt-5.4'], {}), 2);
  const line = text.split('\n').find((l) => l.startsWith(`- ${A}`));
  assert.ok(line, text);
  assert.ok(line.startsWith(`- ${A} — qwen3.8-27b on Workshop Maestro: a model on ANOTHER computer`), line);
  assert.ok(text.includes('- openai/gpt-5.4 — '), 'a non-linked line keeps its shape');
});
