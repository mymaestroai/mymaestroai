'use strict';
// lib/trim-platform-deps: the unused libc copy of the Claude client binary goes, the one the SDK uses stays. Fake
// node_modules trees in temp folders only: the real node_modules is never touched (no trim runs on it here).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync, execFileSync } = require('child_process');
const T = require('../lib/trim-platform-deps');

const ROOT = path.join(__dirname, '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trim-deps-')));
test.after(() => { try { fs.chmodSync(TMP, 0o755); } catch { /* none */ } fs.rmSync(TMP, { recursive: true, force: true }); });

let n = 0;
const fresh = () => { const d = path.join(TMP, `t${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const SCOPE = '@anthropic-ai';
const NESTED = path.join(SCOPE, 'claude-agent-sdk', 'node_modules', SCOPE);
const name = (arch, musl) => `claude-agent-sdk-linux-${arch}${musl ? '-musl' : ''}`;
/** A platform package under <nm>/<place>: package.json, and the `claude` file unless binary === false. */
function pkg(nm, place, pkgName, { binary = true, size = 1024 } = {}) {
  const dir = path.join(nm, place, pkgName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `${SCOPE}/${pkgName}`, version: '1.0.0' }));
  if (binary) fs.writeFileSync(path.join(dir, 'claude'), Buffer.alloc(size), { mode: 0o755 });
  return dir;
}
/** The SDK package itself (entry file), so node can resolve FROM it the way the SDK does. */
function sdk(nm) {
  const dir = path.join(nm, SCOPE, 'claude-agent-sdk');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `${SCOPE}/claude-agent-sdk`, version: '1.0.0', main: 'sdk.mjs' }));
  fs.writeFileSync(path.join(dir, 'sdk.mjs'), '// entry');
  return dir;
}
const has = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
/** A fake tree with both twins at the top level (and optionally nested). -> nm */
function tree({ arch = 'x64', nested = false, top = true } = {}) {
  const nm = path.join(fresh(), 'node_modules');
  sdk(nm);
  if (top) { pkg(nm, SCOPE, name(arch, false)); pkg(nm, SCOPE, name(arch, true)); }
  if (nested) { pkg(nm, NESTED, name(arch, false)); pkg(nm, NESTED, name(arch, true)); }
  return nm;
}
const quiet = () => { const lines = []; return { lines, log: (m) => lines.push(m) }; };

/** The SDK's own rule (sdk.mjs T5, documented in the spec), with node's real resolution FROM the SDK package. */
function sdkPick(nm, { libc, arch, platform = 'linux' }) {
  const fd = '@anthropic-ai/claude-agent-sdk';
  const req = Module.createRequire(path.join(nm, SCOPE, 'claude-agent-sdk', 'sdk.mjs'));
  const cands = (platform === 'linux' ? (libc === 'musl' ? [`${fd}-linux-${arch}-musl`, `${fd}-linux-${arch}`] : [`${fd}-linux-${arch}`, `${fd}-linux-${arch}-musl`]) : [`${fd}-${platform}-${arch}`]).map(u => `${u}/claude`);
  for (const c of cands) { try { const p = req.resolve(c); if (fs.existsSync(p)) return p; } catch { /* next */ } }
  return null;
}

// ── hostLibc ──
test('hostLibc: the SDK test (glibc report, report without glibcVersionRuntime, not linux, no report)', () => {
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: { header: { glibcVersionRuntime: '2.39' } } }), 'glibc');
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: { header: {} } }), 'musl');
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: {} }), 'musl', 'a report without a header: the SDK reads undefined -> musl');
  assert.strictEqual(T.hostLibc({ platform: 'darwin', report: { header: {} } }), null);
  assert.strictEqual(T.hostLibc({ platform: 'win32' }), null);
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: null }), 'glibc', 'no process.report / getReport -> preferMusl false -> glibc');
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: { getReport: () => ({ header: {} }) } }), 'musl', 'a process.report-like object is asked');
  assert.strictEqual(T.hostLibc({ platform: 'linux', report: { getReport: () => ({ header: { glibcVersionRuntime: '2.31' } }) } }), 'glibc');
  if (process.platform === 'linux') assert.ok(['glibc', 'musl'].includes(T.hostLibc()), 'this host');
  else assert.strictEqual(T.hostLibc(), null);
});

// ── planTrim / trimPlatformDeps ──
test('glibc host: the musl twin goes, the glibc one stays; musl host: the glibc twin goes', () => {
  let nm = tree();
  let q = quiet();
  let r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log });
  assert.deepStrictEqual(r.removed, [`${SCOPE}/${name('x64', true)}`]);
  assert.strictEqual(r.skipped, null);
  assert.ok(r.freedBytes >= 1024);
  assert.ok(has(path.join(nm, SCOPE, name('x64', false), 'claude')));
  assert.ok(!has(path.join(nm, SCOPE, name('x64', true))));
  assert.ok(has(path.join(nm, SCOPE, 'claude-agent-sdk', 'sdk.mjs')), 'the SDK itself untouched');
  assert.deepStrictEqual(q.lines.length, 1);
  assert.match(q.lines[0], /^\[trim\] removed the unused Claude client copy for musl \(\d+ MB\)$/);

  nm = tree();
  q = quiet();
  r = T.trimPlatformDeps(path.dirname(nm), { platform: 'linux', arch: 'x64', libc: 'musl', log: q.log });   // an install folder works too
  assert.deepStrictEqual(r.removed, [`${SCOPE}/${name('x64', false)}`]);
  assert.ok(has(path.join(nm, SCOPE, name('x64', true), 'claude')));
  assert.ok(!has(path.join(nm, SCOPE, name('x64', false))));
  assert.match(q.lines[0], /for glibc \(/);
});

test('the preferred package present but its claude binary missing -> nothing removed', () => {
  const nm = path.join(fresh(), 'node_modules');
  sdk(nm);
  pkg(nm, SCOPE, name('x64', false), { binary: false });
  pkg(nm, SCOPE, name('x64', true));
  const plan = T.planTrim(nm, { platform: 'linux', arch: 'x64', libc: 'glibc' });
  assert.deepStrictEqual(plan, { keep: null, remove: [], places: [] });
  const q = quiet();
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log });
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(q.lines, [], 'no line when nothing was removed');
  assert.ok(has(path.join(nm, SCOPE, name('x64', true), 'claude')), 'the SDK falls back to the twin: it stays');
  assert.strictEqual(sdkPick(nm, { libc: 'glibc', arch: 'x64' }), path.join(nm, SCOPE, name('x64', true), 'claude'));
});

test('only one twin present -> nothing removed; a second run is a no-op', () => {
  const nm = path.join(fresh(), 'node_modules');
  sdk(nm);
  pkg(nm, SCOPE, name('x64', false));
  let r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r, { removed: [], freedBytes: 0, skipped: null });
  const nm2 = tree();
  const q = quiet();
  r = T.trimPlatformDeps(nm2, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log });
  assert.strictEqual(r.removed.length, 1);
  r = T.trimPlatformDeps(nm2, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log });
  assert.deepStrictEqual(r, { removed: [], freedBytes: 0, skipped: null });
  assert.strictEqual(q.lines.length, 1, 'one line in all: the second run says nothing');
  assert.ok(has(path.join(nm2, SCOPE, name('x64', false), 'claude')));
});

test('nested layout (claude-agent-sdk/node_modules/@anthropic-ai) is trimmed in place, the top level too', () => {
  const nm = tree({ nested: true });
  const plan = T.planTrim(nm, { platform: 'linux', arch: 'x64', libc: 'glibc' });
  assert.strictEqual(plan.keep, path.join(nm, NESTED, name('x64', false)), 'the nested copy is the one the SDK resolves first');
  assert.deepStrictEqual(plan.remove.sort(), [path.join(nm, NESTED, name('x64', true)), path.join(nm, SCOPE, name('x64', true))].sort());
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r.removed.sort(), [`${SCOPE}/claude-agent-sdk/node_modules/${SCOPE}/${name('x64', true)}`, `${SCOPE}/${name('x64', true)}`].sort());
  for (const place of [SCOPE, NESTED]) {
    assert.ok(has(path.join(nm, place, name('x64', false), 'claude')), place);
    assert.ok(!has(path.join(nm, place, name('x64', true))), place);
  }
  // only nested twins (the staged-update layout): handled in place
  const nm2 = tree({ nested: true, top: false });
  const r2 = T.trimPlatformDeps(nm2, { platform: 'linux', arch: 'x64', libc: 'musl', log: () => {} });
  assert.deepStrictEqual(r2.removed, [`${SCOPE}/claude-agent-sdk/node_modules/${SCOPE}/${name('x64', false)}`]);
  assert.ok(has(path.join(nm2, NESTED, name('x64', true), 'claude')));
});

test('arm64 uses the arm64 names; other arches, other packages and a non-Linux host are untouched', () => {
  const nm = tree({ arch: 'arm64' });
  pkg(nm, SCOPE, name('x64', false)); pkg(nm, SCOPE, name('x64', true));   // another arch: never touched
  pkg(nm, SCOPE, 'claude-agent-sdk-darwin-arm64');
  pkg(nm, SCOPE, 'sdk');
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'arm64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r.removed, [`${SCOPE}/${name('arm64', true)}`]);
  for (const k of [name('arm64', false), name('x64', false), name('x64', true), 'claude-agent-sdk-darwin-arm64', 'sdk', 'claude-agent-sdk']) assert.ok(has(path.join(nm, SCOPE, k)), k);

  const nm2 = tree();
  for (const platform of ['darwin', 'win32', 'android']) {
    const out = T.trimPlatformDeps(nm2, { platform, arch: 'x64', log: () => {} });
    assert.deepStrictEqual(out.removed, [], platform);
    assert.ok(out.skipped, platform);
    assert.deepStrictEqual(T.planTrim(nm2, { platform, arch: 'x64' }), { keep: null, remove: [], places: [] });
  }
  assert.ok(has(path.join(nm2, SCOPE, name('x64', false))) && has(path.join(nm2, SCOPE, name('x64', true))));
});

test('an rmSync that throws: no throw, one log line, the result says skipped', () => {
  const nm = tree();
  const q = quiet();
  let r;
  assert.doesNotThrow(() => { r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log, rm: () => { throw new Error('EACCES: permission denied'); } }); });
  assert.deepStrictEqual(r.removed, []);
  assert.match(r.skipped, /EACCES/);
  assert.deepStrictEqual(q.lines, ['[trim] could not remove the unused Claude client copy: EACCES: permission denied']);
  assert.ok(has(path.join(nm, SCOPE, name('x64', true))));
  // a log that throws and a missing folder never throw either
  assert.doesNotThrow(() => T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => { throw new Error('x'); }, rm: () => { throw new Error('y'); } }));
  assert.strictEqual(T.trimPlatformDeps(path.join(TMP, 'nope'), { platform: 'linux', log: () => {} }).skipped, 'no node_modules folder');
});

test('the final check: the kept binary gone by the time of the removal -> its twin stays', () => {
  const nm = tree();
  let calls = 0;
  const keep = path.join(nm, SCOPE, name('x64', false), 'claude');
  const exists = (p) => { if (p === keep && ++calls > 1) return false; return fs.existsSync(p); };   // there at the plan, gone at the removal
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', exists, log: () => {} });
  assert.deepStrictEqual(r.removed, []);
  assert.ok(has(path.join(nm, SCOPE, name('x64', true))));
});

test('resolution check: after the trim the SDK rule (candidate order, resolved from the SDK package) finds the kept binary', () => {
  for (const libc of ['glibc', 'musl']) {
    for (const layout of [{}, { nested: true }, { nested: true, top: false }]) {
      for (const arch of ['x64', 'arm64']) {
        const nm = tree({ arch, ...layout });
        const plan = T.planTrim(nm, { platform: 'linux', arch, libc });
        const before = sdkPick(nm, { libc, arch });
        T.trimPlatformDeps(nm, { platform: 'linux', arch, libc, log: () => {} });
        const after = sdkPick(nm, { libc, arch });
        const label = `${libc} ${arch} ${JSON.stringify(layout)}`;
        assert.ok(after, label);
        assert.strictEqual(after, path.join(plan.keep, 'claude'), label);
        assert.strictEqual(after, before, `${label}: the SDK uses the same copy as before`);
        assert.ok(after.includes(libc === 'musl' ? `${name(arch, true)}${path.sep}` : `${name(arch, false)}${path.sep}`), label);
      }
    }
  }
});

test('the real SDK still resolves its client the documented way (read only: the files are only looked at)', { skip: process.platform !== 'linux' }, () => {
  const src = path.join(ROOT, 'node_modules', SCOPE, 'claude-agent-sdk', 'sdk.mjs');
  if (!fs.existsSync(src)) return;
  const text = fs.readFileSync(src, 'utf8');
  assert.match(text, /glibcVersionRuntime===void 0/);
  assert.match(text, /\?\[`\$\{([\w$]+)\}-linux-\$\{([\w$]+)\}-musl`,`\$\{\1\}-linux-\$\{\2\}`\]:\[`\$\{\1\}-linux-\$\{\2\}`,`\$\{\1\}-linux-\$\{\2\}-musl`\]/); // minified names differ per SDK version
  // the plan for the real tree is computed (never applied): it keeps the host's preferred copy
  const plan = T.planTrim(path.join(ROOT, 'node_modules'));
  if (plan.keep) assert.ok(plan.keep.endsWith(T.hostLibc() === 'musl' ? `-${process.arch}-musl` : `-${process.arch}`));
});

// ── CLI ──
test('CLI: trims a fake folder, prints the one line, always exits 0', { skip: process.platform !== 'linux' }, () => {
  const CLI = path.join(ROOT, 'lib', 'trim-platform-deps.js');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || TMP };
  const nm = tree({ arch: process.arch });
  let r = spawnSync(process.execPath, [CLI, path.dirname(nm)], { env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const host = T.hostLibc();
  const gone = name(process.arch, host === 'glibc');
  assert.match(r.stdout, new RegExp(`^\\[trim\\] removed the unused Claude client copy for ${host === 'glibc' ? 'musl' : 'glibc'} \\(\\d+ MB\\)\\n$`));
  assert.ok(!has(path.join(nm, SCOPE, gone)));
  r = spawnSync(process.execPath, [CLI, path.dirname(nm)], { env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '', 'nothing left to remove: no line');
  r = spawnSync(process.execPath, [CLI], { env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /^\[trim\] could not remove the unused Claude client copy: no folder given\n$/);
  r = spawnSync(process.execPath, [CLI, path.join(TMP, 'does-not-exist')], { env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0);
  // a removal the file system refuses (a read-only scope folder): still exit 0, one line
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const nm2 = tree({ arch: process.arch });
    const scope = path.join(nm2, SCOPE);
    fs.chmodSync(scope, 0o555);
    try {
      r = spawnSync(process.execPath, [CLI, nm2], { env, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /^\[trim\] could not remove the unused Claude client copy: .+\n$/);
    } finally { fs.chmodSync(scope, 0o755); }
  }
});

// ── git-sync ──
test('git-sync loadTrim: the helper when present, null when require fails or the module is wrong', () => {
  const gs = require('../lib/git-sync');
  assert.strictEqual(gs.loadTrim(), T, 'next to git-sync in the repo: loaded');
  assert.strictEqual(gs.loadTrim(() => { throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' }); }), null);
  assert.strictEqual(gs.loadTrim(() => ({})), null);
  const stub = { trimPlatformDeps: () => {} };
  assert.strictEqual(gs.loadTrim(() => stub), stub);
});

// A throw-away git repo with git-sync (and, when `withHelper`, the trim helper) copied in; a stand-in npm installs a
// package set that includes both libc twins for this computer. No real npm, no network, never the real repo.
function gitScenario(withHelper) {
  const genv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: TMP,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: genv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const root = fresh();
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), other = path.join(root, 'other');
  fs.mkdirSync(path.join(work, 'lib'), { recursive: true });
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(work, 'init', '-q', '-b', 'main');
  fs.copyFileSync(path.join(ROOT, 'lib', 'git-sync.js'), path.join(work, 'lib', 'git-sync.js'));
  if (withHelper) fs.copyFileSync(path.join(ROOT, 'lib', 'trim-platform-deps.js'), path.join(work, 'lib', 'trim-platform-deps.js'));
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  g(work, 'add', '.'); g(work, 'commit', '-q', '-m', 'init');
  g(work, 'remote', 'add', 'origin', origin);
  g(work, 'push', '-q', '-u', 'origin', 'main');
  g(root, 'clone', '-q', origin, other);
  const deps = { '@anthropic-ai/claude-agent-sdk': '^1.0.0' };
  fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'hub', version: '1.0.0', dependencies: deps }) + '\n');
  fs.writeFileSync(path.join(other, 'package-lock.json'), '{}\n');
  g(other, 'add', '.'); g(other, 'commit', '-q', '-m', 'deps'); g(other, 'push', '-q', 'origin', 'main');
  const npm = path.join(root, 'fake-npm.js');
  fs.writeFileSync(npm, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const [cmd] = process.argv.slice(2);
if (cmd === 'ci') {
  const s = path.join('node_modules', '@anthropic-ai');
  for (const n of ['claude-agent-sdk', ${JSON.stringify(name(process.arch, false))}, ${JSON.stringify(name(process.arch, true))}]) {
    fs.mkdirSync(path.join(s, n), { recursive: true });
    fs.writeFileSync(path.join(s, n, 'package.json'), JSON.stringify({ name: '@anthropic-ai/' + n, version: '1.0.0' }));
    if (n !== 'claude-agent-sdk') fs.writeFileSync(path.join(s, n, 'claude'), 'x'.repeat(2048), { mode: 0o755 });
  }
}
`, { mode: 0o755 });
  // a fresh module instance per scenario (REPO_DIR comes from the copy's own folder)
  const sync = require(path.join(work, 'lib', 'git-sync.js'));
  return { work, npm, sync };
}
async function withEnv(vars, fn) {
  const saved = Object.keys(vars).map(k => [k, process.env[k]]);
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('git-sync stagePackages trims the staged node_modules when the helper is there', { skip: process.platform !== 'linux' }, async () => {
  const s = gitScenario(true);
  const logs = [];
  const orig = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  let r;
  try { r = await withEnv({ HUB_NPM: s.npm }, () => s.sync.runUpdate()); } finally { console.log = orig; }
  assert.strictEqual(r.success, true, r.error);
  const scope = path.join(s.work, 'node_modules', SCOPE);
  const host = T.hostLibc();
  assert.ok(has(path.join(scope, name(process.arch, host === 'musl'), 'claude')), 'the copy the SDK uses is in place');
  assert.ok(!has(path.join(scope, name(process.arch, host !== 'musl'))), 'the unused twin was removed before the swap');
  assert.ok(has(path.join(scope, 'claude-agent-sdk', 'package.json')));
  assert.ok(logs.some(l => /^\[trim\] removed the unused Claude client copy for (musl|glibc) \(\d+ MB\)$/.test(l)), logs.join(' | '));
});

test('git-sync stagePackages still works when the helper is absent (copied and run alone): both twins stay', { skip: process.platform !== 'linux' }, async () => {
  const s = gitScenario(false);
  const r = await withEnv({ HUB_NPM: s.npm }, () => s.sync.runUpdate());
  assert.strictEqual(r.success, true, r.error);
  const scope = path.join(s.work, 'node_modules', SCOPE);
  assert.ok(has(path.join(scope, name(process.arch, false), 'claude')));
  assert.ok(has(path.join(scope, name(process.arch, true), 'claude')));
});

// ── client-staging ──
test('client-staging: the staged install trims before ready.json; installLatestDirect trims the install', { skip: process.platform !== 'linux' }, async () => {
  const cs = require('../lib/client-staging');
  const host = T.hostLibc();
  const kept = name(process.arch, host === 'musl');
  const gone = name(process.arch, host !== 'musl');
  const putAll = (nmScope, v) => {
    const sdkDir = path.join(nmScope, 'claude-agent-sdk');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: v }));
    for (const n of [kept, gone]) {
      fs.mkdirSync(path.join(nmScope, n), { recursive: true });
      fs.writeFileSync(path.join(nmScope, n, 'package.json'), JSON.stringify({ name: `@anthropic-ai/${n}`, version: v }));
      fs.writeFileSync(path.join(nmScope, n, 'claude'), 'x', { mode: 0o755 });
    }
  };
  const dir = fresh();
  putAll(path.join(dir, 'node_modules', SCOPE), '1.0.0');
  const run = async (_npm, args) => putAll(path.join(args[args.indexOf('--prefix') + 1], 'node_modules', SCOPE), /@([0-9][^@]*)$/.exec(args[1])[1]);
  const seen = [];
  const log = (m) => { if (/^\[trim\]/.test(m)) seen.push({ m, readyThen: fs.existsSync(cs.readyFile(dir)) }); };
  const r = await cs.stageClient({ installDir: dir, version: '1.2.0', run, log });
  assert.deepStrictEqual(r, { ok: true, version: '1.2.0' });
  const staged = path.join(cs.stagingDir(dir), 'node_modules', SCOPE);
  assert.ok(has(path.join(staged, kept, 'claude')));
  assert.ok(!has(path.join(staged, gone)), 'the unused twin is not staged');
  assert.strictEqual(seen.length, 1, 'the trim said what it removed');
  assert.strictEqual(seen[0].readyThen, false, 'the trim ran BEFORE ready.json was written');
  assert.ok(fs.existsSync(cs.readyFile(dir)));
  assert.ok(has(path.join(dir, 'node_modules', SCOPE, gone)), 'the live node_modules is not touched by staging');

  // the installer's path: straight into node_modules, then the trim
  const dir2 = fresh();
  putAll(path.join(dir2, 'node_modules', SCOPE), '1.0.0');
  const d = await cs.installLatestDirect({ installDir: dir2, npm: 'npm', run: async () => putAll(path.join(dir2, 'node_modules', SCOPE), '1.4.0') });
  assert.strictEqual(d.ok, true, d.error);
  assert.ok(has(path.join(dir2, 'node_modules', SCOPE, kept, 'claude')));
  assert.ok(!has(path.join(dir2, 'node_modules', SCOPE, gone)));
});

// ── install.sh and server.js wiring ──
test('install.sh: the trim runs right after npm ci (and the native rebuild), never fails the step; a dry run prints it', () => {
  const SH = path.join(ROOT, 'install', 'install.sh');
  const src = fs.readFileSync(SH, 'utf8');
  const lines = src.split('\n');
  const ci = lines.findIndex(l => /npm ci --omit=dev --ignore-scripts/.test(l) && !/info /.test(l));
  const trim = lines.findIndex(l => /node "\$DIR\/lib\/trim-platform-deps\.js" "\$DIR"/.test(l));
  const rebuild = lines.findIndex(l => /npm rebuild better-sqlite3 --loglevel=error/.test(l) && !/info /.test(l));
  assert.ok(ci > 0 && trim > ci && trim > rebuild, `npm ci at ${ci}, rebuild at ${rebuild}, trim at ${trim}`);
  assert.match(lines[trim], /^\s*PATH="\$NODE_DIR\/bin:\$PATH" node "\$DIR\/lib\/trim-platform-deps\.js" "\$DIR" \|\| true$/);
  assert.ok(lines.slice(rebuild, trim).some(l => /^\s*fi\s*$/.test(l)), 'after the whole rebuild block');
  const root = fresh();
  const r = spawnSync('bash', ['-c', `MM_INSTALLER_FUNCTIONS_ONLY=1 . "${SH}"; DIR="${path.join(root, 'app')}"; DRY=1; install_packages`], { env: { PATH: process.env.PATH, HOME: root }, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`would run: node ${path.join(root, 'app').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/lib/trim-platform-deps\\.js `));
  assert.deepStrictEqual(fs.readdirSync(root), [], 'the dry run wrote nothing');
});

test('server.js: one start-up trim of its own node_modules, deferred, unref\'d, never under tests', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const at = src.indexOf("require('./lib/trim-platform-deps').trimPlatformDeps(__dirname");
  assert.ok(at > src.indexOf('server.listen(PORT, HOST, () => {'), 'after the server is listening');
  const block = src.slice(src.lastIndexOf('setTimeout(', at), src.indexOf('.unref();', at) + 9);
  assert.match(block, /NODE_TEST_CONTEXT/);
  assert.match(block, /claude-signin-guard'\)\.underTest\(\)/);
  assert.match(block, /\}, 30000\)\.unref\(\);$/);
  assert.match(block, /try \{/);
});

// ── review r1: links ──
test('r1: a node_modules that is a link to another install is left alone (a dev checkout sharing a live tree)', () => {
  const other = tree();                       // the "live" install's node_modules with both twins
  const dev = fresh();
  fs.symlinkSync(other, path.join(dev, 'node_modules'));
  const q = quiet();
  const r = T.trimPlatformDeps(dev, { platform: 'linux', arch: 'x64', libc: 'glibc', log: q.log });
  assert.strictEqual(r.skipped, 'node_modules is a link to another folder');
  assert.deepStrictEqual(r.removed, []);
  assert.ok(has(path.join(other, SCOPE, name('x64', true))), 'the other install keeps its musl copy');
  assert.ok(has(path.join(other, SCOPE, name('x64', false))));
});
test('r1: an @anthropic-ai or SDK folder that links outside the install is left alone', () => {
  const shared = tree();
  const nm = path.join(fresh(), 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(path.join(shared, SCOPE), path.join(nm, SCOPE));
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.strictEqual(r.skipped, '@anthropic-ai is a link to another folder');
  assert.ok(has(path.join(shared, SCOPE, name('x64', true))));
  const nm2 = path.join(fresh(), 'node_modules');
  fs.mkdirSync(path.join(nm2, SCOPE), { recursive: true });
  fs.symlinkSync(path.join(shared, SCOPE, 'claude-agent-sdk'), path.join(nm2, SCOPE, 'claude-agent-sdk'));
  pkg(nm2, SCOPE, name('x64', false)); pkg(nm2, SCOPE, name('x64', true));
  const r2 = T.trimPlatformDeps(nm2, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.strictEqual(r2.skipped, '@anthropic-ai/claude-agent-sdk is a link to another folder');
  assert.ok(has(path.join(nm2, SCOPE, name('x64', true))));
});
test('r1: a kept package (or its claude file) that links into the twin keeps the twin; the SDK still finds its binary', () => {
  // the whole preferred package is a link to the twin folder
  const nm = path.join(fresh(), 'node_modules');
  sdk(nm);
  const twin = pkg(nm, SCOPE, name('x64', true));
  fs.symlinkSync(twin, path.join(nm, SCOPE, name('x64', false)));
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r.removed, []);
  assert.ok(has(path.join(twin, 'claude')));
  assert.ok(sdkPick(nm, { libc: 'glibc', arch: 'x64' }), 'the SDK still resolves a binary');
  // only the claude file links into the twin
  const nm2 = path.join(fresh(), 'node_modules');
  sdk(nm2);
  const twin2 = pkg(nm2, SCOPE, name('x64', true));
  const keep2 = pkg(nm2, SCOPE, name('x64', false), { binary: false });
  fs.symlinkSync(path.join(twin2, 'claude'), path.join(keep2, 'claude'));
  const r2 = T.trimPlatformDeps(nm2, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r2.removed, []);
  assert.ok(fs.existsSync(path.join(keep2, 'claude')), 'the kept path still works');
  assert.ok(sdkPick(nm2, { libc: 'glibc', arch: 'x64' }));
});

// ── review r2: links deeper in the tree ──
test('r2: a nested scope that links to a shared folder (its twin linking back) is left alone; the shared folder keeps its entry', () => {
  const nm = tree();                                          // top level: both twins, real
  const shared = path.join(fresh(), 'shared-scope');
  pkg(shared, '.', name('x64', false));                       // the shared folder's own preferred package
  fs.symlinkSync(path.join(nm, SCOPE, name('x64', true)), path.join(shared, name('x64', true)));   // its twin entry links back into the checkout
  fs.mkdirSync(path.join(nm, SCOPE, 'claude-agent-sdk', 'node_modules'), { recursive: true });
  fs.symlinkSync(shared, path.join(nm, NESTED));              // the SDK's nested scope is a link to the shared folder
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r.removed, []);
  assert.match(String(r.skipped), /is a link/);
  assert.ok(has(path.join(shared, name('x64', true))), 'the shared folder keeps its entry');
  assert.ok(has(path.join(nm, SCOPE, name('x64', true))), 'nothing removed at the top either');
});
test('r2: a nested kept binary that links into the top-level twin stops the whole trim; the SDK still resolves its binary', () => {
  const nm = tree();                                          // top level: both twins with their own binaries
  const nestedKeep = pkg(nm, NESTED, name('x64', false), { binary: false });
  fs.symlinkSync(path.join(nm, SCOPE, name('x64', true), 'claude'), path.join(nestedKeep, 'claude'));
  const before = sdkPick(nm, { libc: 'glibc', arch: 'x64' });
  const r = T.trimPlatformDeps(nm, { platform: 'linux', arch: 'x64', libc: 'glibc', log: () => {} });
  assert.deepStrictEqual(r.removed, []);
  assert.match(String(r.skipped), /is a link/);
  assert.ok(has(path.join(nm, SCOPE, name('x64', true), 'claude')), 'the top-level twin stays');
  assert.strictEqual(sdkPick(nm, { libc: 'glibc', arch: 'x64' }), before, 'the SDK resolves the same binary');
  assert.ok(fs.existsSync(before));
});
