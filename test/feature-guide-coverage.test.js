'use strict';
// The coverage rule for the feature guide: nothing new reaches a person without either a feature entry (templates/features.json)
// or a deliberate "not a feature" mark (templates/feature-guide-baseline.json), and every entry points at things that exist.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const { hubToolNames } = require('./helpers/hub-tool-names');

const ROOT = path.join(__dirname, '..');
const ISO = makeIsolatedInstall('feature-guide-coverage-');   // the tool modules load from a throwaway copy of lib/
const G = require(path.join(ISO.lib, 'feature-guide'));
const FEATURES = G.load({ file: path.join(ROOT, 'templates', 'features.json') }).features;
const BASELINE = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'feature-guide-baseline.json'), 'utf8'));
const RECORDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'settings-records.json'), 'utf8')).records;
const TOOLS = hubToolNames(ISO.lib);

const named = (key) => new Set(FEATURES.flatMap((f) => f[key] || []));
// settings and screens both point at the same records (screens: the ones change_setting cannot switch); a record named in
// either counts as named by an entry.
const namedSettings = () => new Set([...named('settings'), ...named('screens')]);
const hint = (x) => `add a feature entry for ${x} (templates/features.json) or, if it is not a feature, add it to templates/feature-guide-baseline.json`;
const missing = (items, inBaseline, inEntries) => items.filter((x) => !inBaseline.has(x) && !inEntries.has(x));
const pageFile = (p) => `${String(p).replace(/^\//, '').replace(/\.html$/, '')}.html`;

test('every settings record id an entry names exists in templates/settings-records.json', () => {
  const ids = new Set(RECORDS.map((r) => r.id));
  for (const f of FEATURES) for (const id of [...(f.settings || []), ...(f.screens || [])]) assert.ok(ids.has(id), `${f.id}: ${id} is not a settings record`);
});

test('every tool an entry names is a hub tool', () => {
  assert.ok(TOOLS.includes('change_setting') && TOOLS.includes('feature_guide') && TOOLS.includes('model_offer'), 'the tool list is collected');
  for (const f of FEATURES) for (const t of f.tools) assert.ok(TOOLS.includes(t), `${f.id}: ${t} is not a hub tool`);
});

test('every module and page an entry names exists', () => {
  const mods = new Set(fs.readdirSync(path.join(ROOT, 'modules'), { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT, 'modules', d.name, 'module.json'))).map((d) => d.name));
  for (const f of FEATURES) {
    for (const m of f.modules) assert.ok(mods.has(m), `${f.id}: no module ${m}`);
    for (const p of f.pages) assert.ok(fs.existsSync(path.join(ROOT, pageFile(p))), `${f.id}: no page ${p}`);
  }
});

test('every settings record is in the baseline or named by an entry (settings or screens)', () => {
  const left = missing(RECORDS.map((r) => r.id), new Set(BASELINE.records), namedSettings());
  assert.deepEqual(left, [], left.map(hint).join('\n'));
});

test('every hub tool is in the baseline or named by an entry', () => {
  const left = missing(TOOLS, new Set(BASELINE.tools), named('tools'));
  assert.deepEqual(left, [], left.map(hint).join('\n'));
});

test('every add-on module is in the baseline or named by an entry', () => {
  const mods = fs.readdirSync(path.join(ROOT, 'modules'), { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT, 'modules', d.name, 'module.json')))
    .map((d) => JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', d.name, 'module.json'), 'utf8')).id || d.name);
  const left = missing(mods, new Set(BASELINE.modules), named('modules'));
  assert.deepEqual(left, [], left.map(hint).join('\n'));
});

test('every top-level page is in the baseline or named by an entry', () => {
  const pages = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
  const left = missing(pages, new Set(BASELINE.pages), new Set([...named('pages')].map(pageFile)));
  assert.deepEqual(left, [], left.map(hint).join('\n'));
});

test('the check itself works: something new and unnamed is reported with the instruction', () => {
  const left = missing([...TOOLS, 'brand_new_tool'], new Set(BASELINE.tools), named('tools'));
  assert.deepEqual(left, ['brand_new_tool']);
  assert.equal(hint('brand_new_tool'), 'add a feature entry for brand_new_tool (templates/features.json) or, if it is not a feature, add it to templates/feature-guide-baseline.json');
});

test('the baseline file is well formed, sorted, and names only things that exist', () => {
  for (const k of ['records', 'tools', 'modules', 'pages']) assert.ok(Array.isArray(BASELINE[k]) && BASELINE[k].length, k);
  assert.deepEqual(BASELINE.records, [...BASELINE.records].sort());
  const ids = new Set(RECORDS.map((r) => r.id));
  for (const id of BASELINE.records) assert.ok(ids.has(id), `${id} is no longer a settings record: regenerate with node scripts/build-feature-guide.js --baseline`);
});

test('docs/FEATURES.md is in sync with templates/features.json', () => {
  assert.equal(fs.readFileSync(path.join(ROOT, 'docs', 'FEATURES.md'), 'utf8'), G.toMarkdown(FEATURES), 'run node scripts/build-feature-guide.js');
});

test('the build script: --check passes now and fails when the file differs', () => {
  const { spawnSync } = require('child_process');
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-feature-guide.js'), ...a], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(run('--check').status, 0);
  const copy = makeIsolatedInstall('feature-guide-script-', { copy: ['scripts/build-feature-guide.js', 'templates/features.json', 'docs'] });
  fs.writeFileSync(path.join(copy.inst, 'docs', 'FEATURES.md'), 'old\n');
  const r = spawnSync(process.execPath, [path.join(copy.inst, 'scripts', 'build-feature-guide.js'), '--check'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /out of date/);
});
