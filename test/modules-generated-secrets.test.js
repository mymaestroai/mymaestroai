'use strict';
// Generated secrets: a module.json secret with "generate": true is filled by the hub at install (32 random bytes as hex).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('mod-gen-');
const L = (p) => require(path.join(ISO.lib, p));
const { createModules } = L('modules');
const manifestLib = L('modules/manifest');

function writeModule(root, id, extra = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const man = { id, name: `Example ${id}`, category: 'Test', summary: 'A test module.', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read' }, ...extra };
  fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify(man));
  fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ steps: [{ id: 'install', type: 'install', title: 'Install' }, { id: 'done', type: 'finish', title: 'Finish' }] }));
  fs.writeFileSync(path.join(dir, 'server.js'), '// test server\n');
}
function fakeConnectors() {
  const store = [], upserts = [];
  return {
    store, upserts,
    list: () => ({ connectors: store }),
    upsert: (spec) => {
      upserts.push(spec);
      const i = store.findIndex(c => c.id === spec.id);
      const prev = i >= 0 ? store[i] : { secretNames: [], agents: [], enabled: false };
      const secretNames = [...new Set([...prev.secretNames, ...Object.keys(spec.secrets || {})])];
      const { secrets, ...rest } = spec;
      const rec = { ...prev, ...rest, secretNames };
      if (i >= 0) store[i] = rec; else store.push(rec);
      return rec;
    },
    stop() {}, remove() {},
  };
}
function rig(id, secrets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modgen-'));
  const root = path.join(dir, 'modules'), addons = path.join(dir, 'addons');
  fs.mkdirSync(root, { recursive: true });
  writeModule(addons, id, { secrets });
  const cx = fakeConnectors();
  const logs = [];
  const mods = createModules({ root, addonsRoot: addons, dataDir: path.join(dir, 'data-modules'), stateFile: path.join(dir, 'modules.json'), connectorsFile: path.join(dir, 'connectors.json'),
    connectors: cx, listAgents: () => [], publish: () => {}, log: (m) => logs.push(String(m)), runNpm: async () => 'ok' });
  return { dir, cx, logs, mods };
}
const gens = (cx) => cx.upserts.filter(u => u.secrets && u.secrets.EXAMPLE_KEY_SECRET);

test('install fills a generated secret with 32 random bytes as hex; an ordinary secret is not generated; nothing is logged or shown', async () => {
  const r = rig('example-gen', [{ name: 'EXAMPLE_KEY_SECRET', label: 'Key secret', generate: true }, { name: 'EXAMPLE_TOKEN', label: 'Token' }]);
  try {
    assert.deepStrictEqual(r.mods.detail('example-gen').problems, []);
    await r.mods.runStep('example-gen', 'install', {});
    assert.strictEqual(gens(r.cx).length, 1);
    const value = gens(r.cx)[0].secrets.EXAMPLE_KEY_SECRET;
    assert.match(value, /^[0-9a-f]{64}$/);
    assert.deepStrictEqual(Object.keys(gens(r.cx)[0].secrets), ['EXAMPLE_KEY_SECRET']);
    assert.ok(!r.logs.some(l => l.includes(value)), 'the value is never logged');
    assert.ok(!JSON.stringify(r.mods.detail('example-gen')).includes(value), 'the page data never carries it');
    assert.ok(!JSON.stringify(r.mods.list()).includes(value));
    assert.ok(r.mods.detail('example-gen').secretsSet.includes('EXAMPLE_KEY_SECRET'));
    // a value that exists is never replaced
    await r.mods.runStep('example-gen', 'install', {});
    assert.strictEqual(gens(r.cx).length, 1);
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('two installs generate different secrets', async () => {
  const vals = [];
  for (let i = 0; i < 2; i++) {
    const r = rig('example-gen', [{ name: 'EXAMPLE_KEY_SECRET', label: 'Key secret', generate: true }]);
    try { await r.mods.runStep('example-gen', 'install', {}); vals.push(gens(r.cx)[0].secrets.EXAMPLE_KEY_SECRET); }
    finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
  }
  assert.notStrictEqual(vals[0], vals[1]);
});

test('manifest: generate must be true; a generated secret cannot be multiline, a secrets-step field or in its keyFile', () => {
  const base = { id: 'example-gen', name: 'Example', category: 'Test', summary: 'x', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read' } };
  const ok = manifestLib.validateManifest({ ...base, secrets: [{ name: 'A_SECRET', label: 'A', generate: true }] }, 'example-gen');
  assert.deepStrictEqual(ok.problems, []);
  assert.ok(ok.generatedNames.has('A_SECRET'));
  assert.ok(manifestLib.validateManifest({ ...base, secrets: [{ name: 'A_SECRET', label: 'A', generate: 'yes' }] }, 'example-gen').problems.some(x => /generate must be true/.test(x)));
  assert.ok(manifestLib.validateManifest({ ...base, secrets: [{ name: 'A_SECRET', label: 'A', generate: true, multiline: true }] }, 'example-gen').problems.some(x => /multiline/.test(x)));
  const bad = manifestLib.validateSetup({ steps: [
    { id: 'keys', type: 'secrets', title: 'Keys', fields: ['A_SECRET'] },
    { id: 'kf', type: 'secrets', title: 'File', keyFile: { label: 'f', fields: { A_SECRET: ['k'] } } },
    { id: 'done', type: 'finish', title: 'Finish' }] }, ok);
  assert.strictEqual(bad.filter(x => /generated by the hub/.test(x)).length, 2);
});

test('a module whose secrets step lists a generated secret is broken and cannot be installed', async () => {
  const r = rig('example-gen', [{ name: 'EXAMPLE_KEY_SECRET', label: 'Key secret', generate: true }]);
  try {
    const dir = path.join(r.dir, 'addons', 'example-gen');
    fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ steps: [{ id: 'install', type: 'install', title: 'Install' }, { id: 'keys', type: 'secrets', title: 'Keys', fields: ['EXAMPLE_KEY_SECRET'] }, { id: 'done', type: 'finish', title: 'Finish' }] }));
    const row = r.mods.list().find(x => x.id === 'example-gen');
    assert.strictEqual(row.state, 'broken');
    assert.match(JSON.stringify(r.mods.detail('example-gen').problems), /generated by the hub/);
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});
