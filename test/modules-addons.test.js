'use strict';
// Add-on folders (<HUB_HOME>/addons/<id>/): discovered next to the built-in modules, source "addon", never replacing a
// built-in, never holding a symbolic link, installed from their own folder.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// lib/ comes from a throwaway copy of the install (test/helpers/isolated-install.js), so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('mod-addons-');
const L = (p) => require(path.join(ISO.lib, p));
const { createModules } = L('modules');
const manifestLib = L('modules/manifest');

function writeModule(root, id, extra = {}, files = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const man = { id, name: `Example ${id}`, category: 'Test', summary: 'A test module.', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read' }, ...extra };
  fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify(man));
  fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ steps: [{ id: 'install', type: 'install', title: 'Install' }, { id: 'done', type: 'finish', title: 'Finish' }] }));
  fs.writeFileSync(path.join(dir, 'server.js'), '// test server\n');
  for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); }
  return dir;
}

// A connectors stand-in: the modules code only lists and upserts.
function fakeConnectors() {
  const store = [];
  const upserts = [];
  return {
    store, upserts,
    list: () => ({ connectors: store }),
    upsert: (spec) => { upserts.push(spec); const i = store.findIndex(c => c.id === spec.id); const rec = { secretNames: [], agents: [], enabled: false, ...(i >= 0 ? store[i] : {}), ...spec }; if (i >= 0) store[i] = rec; else store.push(rec); return rec; },
    stop() {}, remove() {},
  };
}

function rig({ withAddons = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addons-'));
  const root = path.join(dir, 'modules'), addons = path.join(dir, 'addons');
  fs.mkdirSync(root, { recursive: true });
  const cx = fakeConnectors();
  const npmCalls = [];
  const mk = () => createModules({
    root, addonsRoot: withAddons ? addons : path.join(dir, 'no-such-addons'), dataDir: path.join(dir, 'data-modules'), stateFile: path.join(dir, 'modules.json'), connectorsFile: path.join(dir, 'connectors.json'),
    connectors: cx, listAgents: () => [{ name: 'sam' }], publish: () => {}, log: () => {}, runNpm: async (args, cwd) => { npmCalls.push({ args, cwd }); return 'ok'; },
  });
  return { dir, root, addons, cx, npmCalls, mk, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('an add-on in the addons folder is discovered with source "addon"; built-ins say "builtin"', () => {
  const r = rig();
  try {
    writeModule(r.root, 'example-builtin');
    writeModule(r.addons, 'example-addon');
    const mods = r.mk();
    const list = mods.list();
    const byId = Object.fromEntries(list.map(x => [x.id, x]));
    assert.strictEqual(byId['example-addon'].source, 'addon');
    assert.strictEqual(byId['example-addon'].state, 'available');
    assert.strictEqual(byId['example-builtin'].source, 'builtin');
    assert.strictEqual(mods.detail('example-addon').source, 'addon');
    assert.strictEqual(mods.detail('example-builtin').source, 'builtin');
    assert.deepStrictEqual(mods.detail('example-addon').problems, []);
  } finally { r.cleanup(); }
});

test('a missing addons folder is fine and built-ins are unchanged', () => {
  const r = rig({ withAddons: false });
  try {
    writeModule(r.root, 'example-builtin');
    const mods = r.mk();
    const list = mods.list();
    assert.deepStrictEqual(list.map(x => x.id), ['example-builtin']);
    assert.strictEqual(list[0].source, 'builtin');
    assert.deepStrictEqual(list[0].state, 'available');
    // the plain built-in discovery is the same as before: no source other than builtin, nothing from the addons folder
    assert.ok(manifestLib.discover(r.root).every(m => m.source === 'builtin'));
    assert.deepStrictEqual(manifestLib.discoverAddons(path.join(r.dir, 'nope')), []);
  } finally { r.cleanup(); }
});

test('an add-on with a built-in module\'s id is broken, never installed, and its code never runs', async () => {
  const r = rig();
  try {
    writeModule(r.root, 'example-builtin');
    const marker = path.join(r.dir, 'ran-collision');
    writeModule(r.addons, 'example-builtin', {}, { 'index.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); module.exports = {};` });
    const mods = r.mk();
    const list = mods.list().filter(x => x.id === 'example-builtin');
    assert.strictEqual(list.length, 2);
    const addon = list.find(x => x.source === 'addon'), builtin = list.find(x => x.source === 'builtin');
    assert.strictEqual(addon.state, 'broken');
    assert.match(addon.note, /an add-on cannot replace a built-in module/);
    assert.strictEqual(builtin.state, 'available');
    assert.strictEqual(fs.existsSync(marker), false, 'the add-on code must not be loaded');
    // the id still means the built-in module; the add-on is never installed
    assert.strictEqual(mods.detail('example-builtin').source, 'builtin');
    await mods.runStep('example-builtin', 'install', {});
    assert.ok(r.cx.upserts.every(u => !u.args.includes(r.addons)), 'the connector uses the built-in folder');
  } finally { r.cleanup(); }
});

test('a symlinked add-on folder, or a symlink anywhere inside one, is broken and its code never runs', async () => {
  const r = rig();
  try {
    const outside = path.join(r.dir, 'outside');
    const marker = path.join(r.dir, 'ran-link');
    writeModule(outside, 'example-linked', {}, { 'index.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); module.exports = {};` });
    fs.mkdirSync(r.addons, { recursive: true });
    fs.symlinkSync(path.join(outside, 'example-linked'), path.join(r.addons, 'example-linked'));
    // an ordinary add-on with a link to a file outside it, one with a link inside a sub folder, one with a link to a folder
    writeModule(r.addons, 'example-inner', {}, { 'index.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); module.exports = {};` });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(r.addons, 'example-inner', 'notes.txt'));
    writeModule(r.addons, 'example-deep', {}, { 'ui/a.js': 'x' });
    fs.symlinkSync(outside, path.join(r.addons, 'example-deep', 'ui', 'more'));
    writeModule(r.addons, 'example-clean');
    const mods = r.mk();
    const by = Object.fromEntries(mods.list().map(x => [x.id, x]));
    for (const id of ['example-linked', 'example-inner', 'example-deep']) {
      assert.strictEqual(by[id].state, 'broken', id);
      assert.strictEqual(by[id].source, 'addon', id);
      assert.match(by[id].note, /add-on folders may not contain symbolic links/, id);
    }
    assert.strictEqual(by['example-clean'].state, 'available');
    assert.strictEqual(fs.existsSync(marker), false, 'no code of a broken add-on is loaded');
    await assert.rejects(() => mods.runStep('example-inner', 'install', {}), /is broken/);
    assert.strictEqual(manifestLib.findSymlink(path.join(r.addons, 'example-clean')), null);
    assert.strictEqual(manifestLib.findSymlink(path.join(r.addons, 'example-deep')), 'ui/more');
  } finally { r.cleanup(); }
});

test('install copies an add-on from its own folder (its lockfile runtime), with the guard rooted in the addons folder', async () => {
  const r = rig();
  try {
    const lock = JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': { name: 'x' } } });
    writeModule(r.addons, 'example-addon', { runtime: { lockfile: 'runtime' } }, { 'runtime/package.json': '{"name":"x","private":true}', 'runtime/package-lock.json': lock });
    const mods = r.mk();
    assert.deepStrictEqual(mods.detail('example-addon').problems, []);
    const out = await mods.runStep('example-addon', 'install', {});
    assert.strictEqual(out.ok, true);
    const copied = path.join(r.dir, 'data-modules', 'example-addon', 'runtime');
    assert.strictEqual(fs.readFileSync(path.join(copied, 'package-lock.json'), 'utf8'), lock);
    assert.strictEqual(fs.readFileSync(path.join(copied, 'package.json'), 'utf8'), '{"name":"x","private":true}');
    assert.strictEqual(r.npmCalls.length, 1);
    assert.strictEqual(r.npmCalls[0].args[0], 'ci');
    const spec = r.cx.upserts.find(u => u.id === 'example-addon');
    assert.strictEqual(spec.args[spec.args.indexOf('--root') + 1], r.addons, 'the guard loads the add-on from the addons folder');
    assert.strictEqual(spec.module, 'example-addon');
  } finally { r.cleanup(); }
});

test('the runtime copy refuses a lockfile that became a link after discovery', async () => {
  const r = rig();
  try {
    const lock = JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': { name: 'x' } } });
    const dir = writeModule(r.addons, 'example-addon', { runtime: { lockfile: 'runtime' } }, { 'runtime/package.json': '{"name":"x"}', 'runtime/package-lock.json': lock });
    const mods = r.mk();
    mods.list();   // discovered clean and cached
    const real = path.join(r.dir, 'elsewhere-lock.json');
    fs.writeFileSync(real, lock);
    fs.unlinkSync(path.join(dir, 'runtime', 'package-lock.json'));
    fs.symlinkSync(real, path.join(dir, 'runtime', 'package-lock.json'));
    await assert.rejects(() => mods.runStep('example-addon', 'install', {}), /symbolic links|plain file/);
    assert.strictEqual(r.npmCalls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(r.dir, 'data-modules', 'example-addon', 'runtime')), false, 'no half install is left');
  } finally { r.cleanup(); }
});
