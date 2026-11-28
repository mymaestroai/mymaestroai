'use strict';
// The staged Claude client's dependencies travel with the SDK folder (a new dependency, or another version of one).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const cs = require('../lib/client-staging');

const SDK = '@anthropic-ai/claude-agent-sdk';
const NATIVE = `claude-agent-sdk-${process.platform}-${process.arch}`;

function writePkg(root, name, version, extra = {}, files = {}) {
  const dir = path.join(root, ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, ...extra }));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  return dir;
}
function writeSdk(nm, version, extra, entry) {
  writePkg(nm, SDK, version, { main: 'sdk.mjs', type: 'module', ...extra }, { 'sdk.mjs': entry });
  const nat = writePkg(nm, `@anthropic-ai/${NATIVE}`, version, {}, {});
  fs.writeFileSync(path.join(nat, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
}
const lib = (nm, name, version, extra = {}) => writePkg(nm, name, version, { type: 'module', main: 'index.js', ...extra }, { 'index.js': `export default '${name}@${version}';\n` });

function mkInstall({ stagedDeps = { newdep: '1.0.0', 'left-pad': '^2.0.0' }, stagedLibs = true, entry = "import 'newdep'; import 'left-pad';\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-deps-'));
  const live = path.join(dir, 'node_modules');
  writeSdk(live, '1.0.0', {}, '// old\n');
  lib(live, 'left-pad', '1.0.0');
  const st = path.join(dir, '.client-staging', 'node_modules');
  writeSdk(st, '1.1.0', { dependencies: stagedDeps }, entry);
  if (stagedLibs) { lib(st, 'newdep', '1.0.0'); lib(st, 'left-pad', '2.0.0'); }
  fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.1.0', at: Date.now() }));
  return dir;
}
const ver = (p) => JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8')).version;
const liveSdk = (dir) => path.join(dir, 'node_modules', SDK);
const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test('the staged SDK arrives with its new and changed dependencies, and really loads', () => {
  const dir = mkInstall();
  try {
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.strictEqual(ver(liveSdk(dir)), '1.1.0');
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'newdep')), '1.0.0');
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'left-pad')), '2.0.0');
    assert.strictEqual(ver(path.join(dir, 'node_modules', 'left-pad')), '1.0.0', 'the live top level is untouched');
    assert.ok(!fs.existsSync(path.join(dir, 'node_modules', 'newdep')));
    assert.ok(lines.some(l => /copied 2 dependencies into the client's own folder/.test(l)), lines.join('\n'));
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const c = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(url)}).then(() => process.exit(0), () => process.exit(1))`], { timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME }, cwd: dir });
    assert.strictEqual(c.status, 0, String(c.stderr));
  } finally { cleanup(dir); }
});

test('a required dependency missing from the staged tree: not applied, the live client stays', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0', ghost: '^1.0.0' } });
  try {
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'the staged client is incomplete');
    assert.strictEqual(ver(liveSdk(dir)), '1.0.0');
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', '@anthropic-ai', NATIVE, 'claude')));
    assert.ok(cs.readFailed(dir) || (cs.readReady(dir) && cs.readReady(dir).attempts === 1), 'a failed attempt is counted');
  } finally { cleanup(dir); }
});

test('a missing optional dependency is skipped', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0', 'left-pad': '^2.0.0' }, entry: "import 'newdep'; import 'left-pad';\n" });
  try {
    const p = path.join(dir, '.client-staging', 'node_modules', SDK, 'package.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.optionalDependencies = { 'not-here': '^1.0.0' };
    fs.writeFileSync(p, JSON.stringify(j));
    assert.strictEqual(cs.applyStaged({ installDir: dir, log: () => {} }).applied, true);
  } finally { cleanup(dir); }
});

test('a failing load check rolls the swap back and counts the attempt', () => {
  const dir = mkInstall();
  try {
    const r = cs.applyStaged({ installDir: dir, log: () => {}, loadCheck: () => ({ ok: false, reason: 'cannot import' }) });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'verification failed');
    assert.strictEqual(ver(liveSdk(dir)), '1.0.0');
    assert.ok(!fs.existsSync(cs.swapFile(dir)));
    const f = cs.readFailed(dir);
    assert.ok(f && f.version === '1.1.0' && f.attempts === 1, JSON.stringify(f));
    assert.ok(/cannot import/.test(f.reason));
  } finally { cleanup(dir); }
});

test('the load check receives the live SDK entry', () => {
  const dir = mkInstall();
  try {
    let seen = null;
    cs.applyStaged({ installDir: dir, log: () => {}, loadCheck: (d, entry) => { seen = entry; return { ok: true }; } });
    assert.strictEqual(seen, path.join(liveSdk(dir), 'sdk.mjs'));
  } finally { cleanup(dir); }
});

test('a dependency already live at the same version is copied too (the staged tree moves whole)', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0', 'left-pad': '^1.0.0' }, entry: "import 'newdep'; import 'left-pad';\n" });
  try {
    // staged left-pad is the same version as the live one
    const st = path.join(dir, '.client-staging', 'node_modules');
    fs.rmSync(path.join(st, 'left-pad'), { recursive: true });
    lib(st, 'left-pad', '1.0.0');
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'newdep')));
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'left-pad')), '1.0.0', 'left-pad is nested in the SDK');
    assert.strictEqual(ver(path.join(dir, 'node_modules', 'left-pad')), '1.0.0', 'the live top level is untouched');
  } finally { cleanup(dir); }
});

// A CommonJS package whose dependency is required lazily, inside a function.
function lazyPkg(nm, name, version, depName, depRange) {
  return writePkg(nm, name, version, { main: 'index.js', dependencies: { [depName]: depRange } },
    { 'index.js': `module.exports = { depVersion() { return require(${JSON.stringify(`${depName}/package.json`)}).version; } };\n` });
}
function runChild(dir, code) {
  const c = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME }, cwd: dir, encoding: 'utf8' });
  assert.strictEqual(c.status, 0, String(c.stderr));
  return c.stdout.trim();
}

test('a reused package (same version live) whose staged copy needs another version of its dependency gets the staged one', () => {
  const dir = mkInstall({ stagedDeps: { 'a-pkg': '1.0.0' }, stagedLibs: false,
    entry: "import a from 'a-pkg';\nexport const depVersion = () => a.depVersion();\n" });
  try {
    const live = path.join(dir, 'node_modules');
    const st = path.join(dir, '.client-staging', 'node_modules');
    // live: a-pkg@1.0.0 needs b-pkg@1; staged: the same a-pkg@1.0.0 (by version) needs b-pkg@2
    lazyPkg(live, 'a-pkg', '1.0.0', 'b-pkg', '^1.0.0');
    writePkg(live, 'b-pkg', '1.0.0', { main: 'index.js' }, { 'index.js': 'module.exports = 1;\n' });
    lazyPkg(st, 'a-pkg', '1.0.0', 'b-pkg', '^2.0.0');
    writePkg(st, 'b-pkg', '2.0.0', { main: 'index.js' }, { 'index.js': 'module.exports = 2;\n' });
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'a-pkg')), '1.0.0');
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'b-pkg')), '2.0.0');
    assert.strictEqual(ver(path.join(live, 'b-pkg')), '1.0.0', 'the live top level is untouched');
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const out = runChild(dir, `import(${JSON.stringify(url)}).then((m) => { console.log(m.depVersion()); process.exit(0); }, (e) => { console.error(e); process.exit(1); })`);
    assert.strictEqual(out, '2.0.0');
  } finally { cleanup(dir); }
});

test('a peer dependency is not copied; the SDK and its packages use the installed one', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0' }, stagedLibs: false,
    entry: "import z from 'zod-like';\nimport n from 'newdep';\nexport { z, n };\n" });
  try {
    const live = path.join(dir, 'node_modules');
    const st = path.join(dir, '.client-staging', 'node_modules');
    const p = path.join(st, SDK, 'package.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.peerDependencies = { 'zod-like': '^1.0.0 || ^3.0.0' };
    fs.writeFileSync(p, JSON.stringify(j));
    lib(live, 'zod-like', '1.0.0');
    lib(st, 'zod-like', '3.0.0');
    // newdep lists the SDK's peer as a regular dependency too: still not copied (the host's copy is used, and the host's
    // 1.0.0 is inside newdep's range)
    writePkg(st, 'newdep', '1.0.0', { type: 'module', main: 'index.js', dependencies: { 'zod-like': '^1.0.0 || ^3.0.0' } },
      { 'index.js': "import z from 'zod-like';\nexport default z;\n" });
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'newdep')));
    assert.ok(!fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'zod-like')), 'the peer is not copied');
    assert.strictEqual(ver(path.join(live, 'zod-like')), '1.0.0');
    assert.ok(lines.some(l => /zod-like is a peer dependency/.test(l)), lines.join('\n'));
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const out = runChild(dir, `import(${JSON.stringify(url)}).then((m) => { console.log(m.z + ' ' + m.n); process.exit(0); }, (e) => { console.error(e); process.exit(1); })`);
    assert.strictEqual(out, 'zod-like@1.0.0 zod-like@1.0.0');
  } finally { cleanup(dir); }
});

test('a required peer missing from the installed packages: not applied, the live client stays', () => {
  const dir = mkInstall();
  try {
    const st = path.join(dir, '.client-staging', 'node_modules');
    const p = path.join(st, SDK, 'package.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.peerDependencies = { 'zod-like': '^1.0.0', 'opt-peer': '^1.0.0' };
    j.peerDependenciesMeta = { 'opt-peer': { optional: true } };
    fs.writeFileSync(p, JSON.stringify(j));
    lib(st, 'zod-like', '1.0.0');   // in the staged tree only: a peer must be the host's
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'the staged client is incomplete');
    assert.strictEqual(ver(liveSdk(dir)), '1.0.0');
    assert.ok(!fs.existsSync(path.join(dir, 'node_modules', 'zod-like')), 'never written into the live top level');
    assert.ok(lines.some(l => /peer dependency zod-like/.test(l)), lines.join('\n'));
    assert.ok(!lines.some(l => /opt-peer/.test(l)), 'an optional peer is not required');
    assert.ok(cs.readFailed(dir) || (cs.readReady(dir) && cs.readReady(dir).attempts === 1), 'a failed attempt is counted');
  } finally { cleanup(dir); }
});

// ---- satisfies(): the local range check ----

test('satisfies: exact, =, v-prefix and any', () => {
  assert.strictEqual(cs.satisfies('1.2.3', '1.2.3'), true);
  assert.strictEqual(cs.satisfies('1.2.4', '1.2.3'), false);
  assert.strictEqual(cs.satisfies('1.2.3', '=1.2.3'), true);
  assert.strictEqual(cs.satisfies('1.2.3', 'v1.2.3'), true);
  for (const r of ['', '*', 'x', 'X', '  ']) assert.strictEqual(cs.satisfies('9.9.9', r), true, JSON.stringify(r));
});

test('satisfies: caret', () => {
  assert.strictEqual(cs.satisfies('1.9.0', '^1.2.3'), true);
  assert.strictEqual(cs.satisfies('1.2.2', '^1.2.3'), false);
  assert.strictEqual(cs.satisfies('2.0.0', '^1.2.3'), false);
  assert.strictEqual(cs.satisfies('0.2.9', '^0.2.3'), true);
  assert.strictEqual(cs.satisfies('0.3.0', '^0.2.3'), false);
  assert.strictEqual(cs.satisfies('0.0.3', '^0.0.3'), true);
  assert.strictEqual(cs.satisfies('0.0.4', '^0.0.3'), false);
  assert.strictEqual(cs.satisfies('1.5.0', '^1'), true);
  assert.strictEqual(cs.satisfies('0.9.0', '^0.x'), true);
  assert.strictEqual(cs.satisfies('1.0.0', '^0.x'), false);
});

test('satisfies: tilde', () => {
  assert.strictEqual(cs.satisfies('1.2.9', '~1.2.3'), true);
  assert.strictEqual(cs.satisfies('1.3.0', '~1.2.3'), false);
  assert.strictEqual(cs.satisfies('1.2.2', '~1.2.3'), false);
  assert.strictEqual(cs.satisfies('1.9.0', '~1'), true);
  assert.strictEqual(cs.satisfies('2.0.0', '~1'), false);
});

test('satisfies: comparators and AND sets', () => {
  assert.strictEqual(cs.satisfies('1.0.0', '>=1.0.0'), true);
  assert.strictEqual(cs.satisfies('0.9.9', '>=1.0.0'), false);
  assert.strictEqual(cs.satisfies('1.0.0', '>1.0.0'), false);
  assert.strictEqual(cs.satisfies('1.0.1', '>1.0.0'), true);
  assert.strictEqual(cs.satisfies('2.0.0', '<=2.0.0'), true);
  assert.strictEqual(cs.satisfies('2.0.1', '<=2.0.0'), false);
  assert.strictEqual(cs.satisfies('2.0.0', '<2.0.0'), false);
  assert.strictEqual(cs.satisfies('1.5.0', '>=1.0.0 <2.0.0'), true);
  assert.strictEqual(cs.satisfies('2.0.0', '>=1.0.0 <2.0.0'), false);
  assert.strictEqual(cs.satisfies('1.5.0', '>= 1.0.0 < 2.0.0'), true, 'a space after the operator');
  assert.strictEqual(cs.satisfies('1.2.5', '>1.2'), false, '>1.2 means >=1.3.0');
  assert.strictEqual(cs.satisfies('1.2.9', '<=1.2'), true, '<=1.2 means <1.3.0');
});

test('satisfies: OR sets', () => {
  assert.strictEqual(cs.satisfies('1.0.0', '^1.0.0 || ^3.0.0'), true);
  assert.strictEqual(cs.satisfies('3.2.0', '^1.0.0 || ^3.0.0'), true);
  assert.strictEqual(cs.satisfies('2.0.0', '^1.0.0 || ^3.0.0'), false);
});

test('satisfies: hyphen ranges', () => {
  assert.strictEqual(cs.satisfies('1.2.3', '1.2.3 - 2.3.4'), true);
  assert.strictEqual(cs.satisfies('2.3.4', '1.2.3 - 2.3.4'), true);
  assert.strictEqual(cs.satisfies('2.3.5', '1.2.3 - 2.3.4'), false);
  assert.strictEqual(cs.satisfies('2.3.9', '1.2 - 2.3'), true, 'a partial upper end takes its whole minor');
  assert.strictEqual(cs.satisfies('2.4.0', '1.2 - 2.3'), false);
  assert.strictEqual(cs.satisfies('1.1.9', '1.2 - 2.3'), false);
});

test('satisfies: x-ranges', () => {
  assert.strictEqual(cs.satisfies('1.9.9', '1.x'), true);
  assert.strictEqual(cs.satisfies('2.0.0', '1.x'), false);
  assert.strictEqual(cs.satisfies('1.2.7', '1.2.x'), true);
  assert.strictEqual(cs.satisfies('1.3.0', '1.2.x'), false);
  assert.strictEqual(cs.satisfies('1.2.0', '1.2.*'), true);
  assert.strictEqual(cs.satisfies('1.4.0', '1'), true);
  assert.strictEqual(cs.satisfies('1.4.0', '1.2'), false);
});

test('satisfies: an installed prerelease satisfies only a range naming exactly that version (fails closed); a release still compares by its core', () => {
  assert.strictEqual(cs.satisfies('1.2.3-beta.1', '^1.2.3'), false);
  assert.strictEqual(cs.satisfies('2.0.0-rc.1', '>=2.0.0'), false, 'a release candidate never passes for the release');
  assert.strictEqual(cs.satisfies('3.0.0-rc.2', '^3.0.0'), false);
  assert.strictEqual(cs.satisfies('2.0.0-alpha', '<2.0.0'), false);
  assert.strictEqual(cs.satisfies('2.0.0-rc.1', '2.0.0-rc.1'), true);
  assert.strictEqual(cs.satisfies('2.0.0-rc.1', '=2.0.0-rc.1'), true);
  assert.strictEqual(cs.satisfies('1.2.3+build.5', '^1.2.3'), false);
  // a range naming a prerelease is not supported: fails closed for a stable installed version too
  assert.strictEqual(cs.satisfies('1.2.3', '>=1.2.3-beta'), false);
  assert.strictEqual(cs.satisfies('2.0.0', '2.0.0-rc.1'), false, 'stable 2.0.0 never passes for a pinned release candidate');
  assert.strictEqual(cs.satisfies('2.0.0', '=2.0.0-rc.1'), false);
  assert.strictEqual(cs.satisfies('1.5.0', '1.0.0 - 2.0.0'), true, 'a hyphen range is still read');
});

test('satisfies: what it cannot parse fails closed', () => {
  for (const r of ['latest', 'npm:zod@^3', 'github:x/y', 'file:../z', '^1.2.3.4', '>=1.0.0 <', '1.x.2', '^1 || next', '>>1', null, undefined, 3]) {
    assert.strictEqual(cs.satisfies('1.2.3', r), false, JSON.stringify(r));
  }
  assert.strictEqual(cs.satisfies('1.2', '*'), false, 'a version that is not x.y.z');
  assert.strictEqual(cs.satisfies('not-a-version', '*'), false);
});

// ---- (h) the SDK's own peer: the installed version must be in the SDK's range ----

function setSdkPeers(dir, peers, meta) {
  const p = path.join(dir, '.client-staging', 'node_modules', SDK, 'package.json');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.peerDependencies = peers;
  if (meta) j.peerDependenciesMeta = meta;
  fs.writeFileSync(p, JSON.stringify(j));
}

test('(h) an SDK peer installed at a version outside the SDK range: not applied, the log names peer, range and version', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0' }, stagedLibs: false, entry: "import 'zod-like'; import 'newdep';\n" });
  try {
    const live = path.join(dir, 'node_modules');
    const st = path.join(dir, '.client-staging', 'node_modules');
    setSdkPeers(dir, { 'zod-like': '^3.24.1' });
    lib(live, 'zod-like', '3.20.0');
    lib(st, 'zod-like', '3.25.0');   // the staged tree has a good one; it must still not be used
    lib(st, 'newdep', '1.0.0');
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'the staged client is incomplete');
    assert.strictEqual(ver(liveSdk(dir)), '1.0.0');
    assert.ok(!fs.existsSync(path.join(st, SDK, 'node_modules', 'zod-like')), 'never copied');
    assert.ok(lines.some(l => /zod-like/.test(l) && l.includes('^3.24.1') && /3\.20\.0/.test(l)), lines.join('\n'));
  } finally { cleanup(dir); }
});

test('(h) an SDK peer installed inside the SDK range: applied, not copied, the SDK uses the installed one', () => {
  const dir = mkInstall({ stagedDeps: { newdep: '1.0.0' }, stagedLibs: false,
    entry: "import z from 'zod-like';\nimport 'newdep';\nexport { z };\n" });
  try {
    const live = path.join(dir, 'node_modules');
    const st = path.join(dir, '.client-staging', 'node_modules');
    setSdkPeers(dir, { 'zod-like': '^3.24.1' });
    lib(live, 'zod-like', '3.24.2');
    lib(st, 'zod-like', '3.25.0');
    lib(st, 'newdep', '1.0.0');
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.ok(!fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'zod-like')), 'the peer is not copied');
    assert.ok(fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'newdep')));
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const out = runChild(dir, `import(${JSON.stringify(url)}).then((m) => { console.log(m.z); process.exit(0); }, (e) => { console.error(e); process.exit(1); })`);
    assert.strictEqual(out, 'zod-like@3.24.2');
  } finally { cleanup(dir); }
});

// ---- (i) a peer of some other package is an ordinary package ----

test('(i) a peer declared by a non-SDK package is copied with the closure (the staged version, not the host one)', () => {
  const dir = mkInstall({ stagedDeps: { 'uses-peer': '1.0.0', 'other': '1.0.0' }, stagedLibs: false,
    entry: "import u from 'uses-peer';\nexport { u };\n" });
  try {
    const live = path.join(dir, 'node_modules');
    const st = path.join(dir, '.client-staging', 'node_modules');
    lib(live, 'react-like', '1.0.0');   // the host has another version; it must not be the one used
    writePkg(st, 'uses-peer', '1.0.0', { type: 'module', main: 'index.js', peerDependencies: { 'react-like': '^2.0.0' } },
      { 'index.js': "import r from 'react-like';\nexport default r;\n" });
    // another closure package lists it as a regular dependency: earlier that kept it out everywhere
    lib(st, 'other', '1.0.0', { dependencies: { 'react-like': '^2.0.0' } });
    lib(st, 'react-like', '2.0.0');
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'react-like')), '2.0.0', 'copied like any package');
    assert.strictEqual(ver(path.join(live, 'react-like')), '1.0.0', 'the live top level is untouched');
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const out = runChild(dir, `import(${JSON.stringify(url)}).then((m) => { console.log(m.u); process.exit(0); }, (e) => { console.error(e); process.exit(1); })`);
    assert.strictEqual(out, 'react-like@2.0.0');
  } finally { cleanup(dir); }
});

test('(i) a peer declared only by a non-SDK package (nobody depends on it regularly) is still copied', () => {
  const dir = mkInstall({ stagedDeps: { 'uses-peer': '1.0.0' }, stagedLibs: false, entry: "import 'uses-peer';\n" });
  try {
    const st = path.join(dir, '.client-staging', 'node_modules');
    lib(st, 'uses-peer', '1.0.0', { peerDependencies: { 'react-like': '^2.0.0' } });
    lib(st, 'react-like', '2.0.0');
    const r = cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.strictEqual(ver(path.join(liveSdk(dir), 'node_modules', 'react-like')), '2.0.0');
  } finally { cleanup(dir); }
});

// ---- (j) a closure package's regular dependency on an SDK peer name gets the host's copy ----

function mkPeerDependent(hostVersion) {
  const dir = mkInstall({ stagedDeps: { 'zod-user': '1.0.0' }, stagedLibs: false,
    entry: "import z from 'zod-like';\nimport u from 'zod-user';\nexport { z, u };\n" });
  const live = path.join(dir, 'node_modules');
  const st = path.join(dir, '.client-staging', 'node_modules');
  setSdkPeers(dir, { 'zod-like': '^3.0.0' });
  lib(live, 'zod-like', hostVersion);
  lib(st, 'zod-like', '3.25.0');
  writePkg(st, 'zod-user', '1.0.0', { type: 'module', main: 'index.js', dependencies: { 'zod-like': '^3.23.0' } },
    { 'index.js': "import z from 'zod-like';\nexport default z;\n" });
  return dir;
}

test('(j) a closure package needs an SDK peer at a range the host version is outside of: not applied', () => {
  const dir = mkPeerDependent('3.1.0');   // inside the SDK's ^3.0.0, outside zod-user's ^3.23.0
  try {
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'the staged client is incomplete');
    assert.strictEqual(ver(liveSdk(dir)), '1.0.0');
    assert.ok(lines.some(l => /zod-user/.test(l) && /zod-like/.test(l) && l.includes('^3.23.0') && /3\.1\.0/.test(l)), lines.join('\n'));
  } finally { cleanup(dir); }
});

test('(j) a closure package needs an SDK peer and the host version is in its range: applied, the host copy is used', () => {
  const dir = mkPeerDependent('3.24.0');
  try {
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.strictEqual(r.applied, true, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'zod-user')));
    assert.ok(!fs.existsSync(path.join(liveSdk(dir), 'node_modules', 'zod-like')), 'not copied to the SDK top level');
    assert.ok(lines.some(l => /zod-like is a peer dependency of the client; the installed 3\.24\.0 is used/.test(l)), lines.join('\n'));
    const url = pathToFileURL(path.join(liveSdk(dir), 'sdk.mjs')).href;
    const out = runChild(dir, `import(${JSON.stringify(url)}).then((m) => { console.log(m.z + ' ' + m.u); process.exit(0); }, (e) => { console.error(e); process.exit(1); })`);
    assert.strictEqual(out, 'zod-like@3.24.0 zod-like@3.24.0', 'the SDK and zod-user share the host instance');
  } finally { cleanup(dir); }
});
