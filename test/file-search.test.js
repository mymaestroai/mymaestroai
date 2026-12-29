'use strict';
// Glob and the Grep fallback run in a short-lived child process: same answers as the old in-process code,
// boxed agents stay in their box, the child gets a bare environment, Stop and the time limit end it at once,
// a memory limit ends it without hurting the server, and the child ends itself when its parent is gone.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createHubTools } = require('../lib/hub-tools');
const { createFileSearch, CHILD_FILE, defaultHeapMb } = require('../lib/file-search-run');
const { SKIP_DIRS } = require('../lib/file-search');
const pathConfine = require('../lib/path-confine');

const made = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'file-search-test-')); made.push(d); return fs.realpathSync(d); }
test.after(() => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });

const noRg = async (file, args, opts) => { if (file === 'rg') { const e = new Error('spawn rg ENOENT'); e.code = 'ENOENT'; throw e; } return require('util').promisify(require('child_process').execFile)(file, args, opts); };
const tools = (o = {}) => createHubTools({ exec: noRg, log: () => {}, ...o });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (!alive(pid)) return true; await sleep(20); } return !alive(pid); }
const HANG = ['-e', 'setInterval(()=>{},1000)'];
const hangSpawn = (pids = []) => (cmd, args, opts) => { const c = spawn(process.execPath, HANG, opts); pids.push(c.pid); return c; };

// the old in-process Glob, copied as it was
function oldGlob({ pattern, base, realMounts = null }) {
  const pat = String(pattern || '').trim();
  if (!pat) return 'Error: pattern is required';
  let files;
  try { files = fs.globSync(pat, { cwd: base, exclude: (name) => SKIP_DIRS.has(path.basename(String(name))) }); }
  catch (e) { return `Error: ${e.message}`; }
  const rows = [];
  for (const f of files) {
    const full = path.resolve(base, f);
    if (realMounts) { let land; try { land = pathConfine.resolveLanding(full); } catch { continue; } if (!pathConfine.underAny(land, realMounts)) continue; }
    try { const st = fs.statSync(full); if (st.isFile()) rows.push({ full, m: st.mtimeMs }); } catch {}
  }
  if (!rows.length) return '(no matches)';
  rows.sort((a, b) => b.m - a.m);
  const shown = rows.slice(0, 200).map(r => r.full);
  return shown.join('\n') + (rows.length > 200 ? `\n(${rows.length - 200} more; narrow the pattern)` : '');
}

function fixture() {
  const d = tmp();
  const put = (rel, text, t) => {
    const f = path.join(d, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text);
    if (t) fs.utimesSync(f, t, t);
  };
  put('a.js', 'alpha\nbeta\n', 1000); put('b.py', 'beta\n', 2000); put('src/c.js', 'const x = beta();\n', 3000);
  put('src/deep/d.ts', 'beta\n', 4000); put('.hidden/e.js', 'beta\n', 5000); put('.dot.js', 'beta\n', 6000);
  put('node_modules/x/n.js', 'beta\n', 7000); put('.git/g.js', 'beta\n', 7100); put('dist/out.js', 'beta\n', 7200);
  put('sp ace.js', 'beta\n', 8000); put('new\nline.js', 'beta\n', 9000);
  put('same1.txt', 'one\n', 500); put('same2.txt', 'one\n', 500); put('same3.txt', 'one\n', 500); put('same4.txt', 'one\n', 500);
  fs.mkdirSync(path.join(d, 'folder.js'));
  for (let i = 0; i < 205; i++) put(`many/f${String(i).padStart(3, '0')}.log`, 'x\n', 100 + i);
  return d;
}

test('Glob through the child gives what the old in-process Glob gave', async () => {
  const d = fixture();
  const fileSearch = createFileSearch();
  const t = tools({ cwd: d, fileSearch });
  const cases = [
    { pattern: '**/*.{js,py}' }, { pattern: '*.js' }, { pattern: '**/*' }, { pattern: '*.js', path: path.join(d, 'src') },
    { pattern: '**/*.ts' }, { pattern: '**/*.zig' }, { pattern: 'same*.txt' }, { pattern: '**/*.js', path: path.join(d, 'src') },
    { pattern: '.*' }, { pattern: '**/.*/*.js' }, { pattern: '*' }, { pattern: '  *.py  ' }, { pattern: 'sp*' }, { pattern: 'new*' }, { pattern: 'many/*.log' },
    { pattern: '*.js', path: path.join(d, 'nope') }, { pattern: '**/*.js', path: path.join(d, 'nope', 'deeper') },
  ];
  for (const c of cases) {
    const base = c.path || d;
    assert.strictEqual((await t.call('Glob', c)).text, oldGlob({ pattern: c.pattern, base }), JSON.stringify(c));
  }
  const txt = (await t.call('Glob', { pattern: '**/*' })).text;
  assert.ok(!txt.includes('node_modules') && !txt.includes(`${path.sep}.git${path.sep}`) && !txt.includes(`${path.sep}dist${path.sep}`), 'skipped folders');
  assert.ok(!txt.split('\n').includes(path.join(d, 'folder.js')), 'a directory is not listed');
  assert.ok(txt.split('\n').includes(path.join(d, 'sp ace.js')) && txt.split('\n').includes(path.join(d, 'new\nline.js')) === false, 'a newline in a name splits the line as it always did');
  const same = (await t.call('Glob', { pattern: 'same*.txt' })).text;
  assert.strictEqual(same, oldGlob({ pattern: 'same*.txt', base: d }), 'equal mtimes keep their order');
  assert.strictEqual(same.split('\n').length, 4);
  const many = (await t.call('Glob', { pattern: 'many/*.log' })).text.split('\n');
  assert.strictEqual(many.length, 201);
  assert.strictEqual(many[200], '(5 more; narrow the pattern)');
  assert.strictEqual(many[0], path.join(d, 'many', 'f204.log'), 'newest first');
  assert.strictEqual((await t.call('Glob', { pattern: '**/*.js', path: path.join(d, 'nope') })).text, '(no matches)');
  assert.strictEqual((await t.call('Glob', { pattern: '   ' })).text, 'Error: pattern is required');
  assert.strictEqual((await t.call('Glob', { pattern: '' })).text, 'Error: pattern is required');
});

test('Glob keeps the full list for preserve, with the same label, only when there are matches', async () => {
  const d = fixture();
  const kept = [];
  const t = tools({ cwd: d, fileSearch: createFileSearch(), preserve: (text, label) => kept.push({ text, label }) });
  const r = (await t.call('Glob', { pattern: 'many/*.log' })).text;
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(kept[0].label, 'Glob:many/*.log');
  assert.strictEqual(kept[0].text.split('\n').length, 205);
  assert.strictEqual(r.split('\n').length, 201);
  await t.call('Glob', { pattern: '**/*.zig' });
  assert.strictEqual(kept.length, 1, 'no matches, nothing kept');
  const plain = tools({ cwd: d, fileSearch: createFileSearch() });
  await plain.call('Glob', { pattern: '*.py' });   // no preserve: nothing to keep, and no error
});

test('boxed: a symlink to an outside file or folder is not listed, and the parent drops an outside path again', async () => {
  const root = tmp();
  const mount = path.join(root, 'mount'), outside = path.join(root, 'outside');
  fs.mkdirSync(mount); fs.mkdirSync(path.join(outside, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'S'); fs.writeFileSync(path.join(outside, 'dir', 'inner.txt'), 'S');
  fs.writeFileSync(path.join(mount, 'real.txt'), 'R');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(mount, 'leak.txt'));
  fs.symlinkSync(path.join(outside, 'dir'), path.join(mount, 'leakdir'));
  const sandbox = { mounts: [mount], exec: async () => ({ stdout: '', stderr: '', code: 0 }) };
  const t = tools({ cwd: mount, sandbox, fileSearch: createFileSearch() });
  const g = (await t.call('Glob', { pattern: '**/*' })).text;
  assert.strictEqual(g, path.join(mount, 'real.txt'));
  const gr = (await t.call('Grep', { pattern: 'S', path: mount })).text;
  assert.strictEqual(gr, '(no matches)');
  // a child that (wrongly) lists an outside path: the parent checks again
  const fake = { limitMs: 60000, search: async () => ({ ok: true, header: { total: 2, shown: [path.join(mount, 'real.txt'), path.join(outside, 'secret.txt')] }, body: '' }) };
  const t2 = tools({ cwd: mount, sandbox, fileSearch: fake });
  assert.strictEqual((await t2.call('Glob', { pattern: '*' })).text, `${path.join(mount, 'real.txt')}`);
  const fakeLeakOnly = { limitMs: 60000, search: async () => ({ ok: true, header: { total: 1, shown: [path.join(mount, 'leak.txt')] }, body: '' }) };
  assert.strictEqual((await tools({ cwd: mount, sandbox, fileSearch: fakeLeakOnly }).call('Glob', { pattern: '*' })).text, '(no matches)');
});

test('the child gets a bare environment', async () => {
  const d = fixture();
  const seen = [];
  const spawnImpl = (cmd, args, opts) => { seen.push({ cmd, args, opts }); return spawn(cmd, args, opts); };
  process.env.FAKE_API_KEY = 'fake-key-for-test';
  try {
    const fs1 = createFileSearch({ spawnImpl });
    const r = await tools({ cwd: d, fileSearch: fs1 }).call('Glob', { pattern: '*.py' });
    assert.strictEqual(r.text, path.join(d, 'b.py'));
  } finally { delete process.env.FAKE_API_KEY; }
  assert.strictEqual(seen.length, 1);
  const { cmd, args, opts } = seen[0];
  assert.strictEqual(cmd, process.execPath);
  assert.deepStrictEqual(args, [CHILD_FILE]);
  assert.strictEqual(opts.cwd, path.dirname(CHILD_FILE));
  assert.deepStrictEqual(opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.strictEqual(opts.windowsHide, true);
  assert.strictEqual(opts.env.NODE_NO_WARNINGS, '1');
  for (const k of Object.keys(opts.env)) assert.ok(['NODE_NO_WARNINGS', 'SystemRoot'].includes(k), `unexpected env name ${k}`);
  assert.ok(!('FAKE_API_KEY' in opts.env) && !('PATH' in opts.env));
});

test('default heap: 2048 MB, at most a quarter of memory, at least 256', () => {
  const h = defaultHeapMb();
  assert.ok(h >= 256 && h <= 2048);
  assert.strictEqual(h, Math.max(256, Math.min(2048, Math.floor(os.totalmem() / 4 / 1048576))));
});

test('time limit: a plain message, the child is gone, and the slot is free again', async () => {
  const d = fixture();
  const pids = [];
  const fsr = createFileSearch({ spawnImpl: hangSpawn(pids), limitMs: 1000 });
  const t = tools({ cwd: d, fileSearch: fsr });
  const t0 = Date.now();
  const r = await t.call('Glob', { pattern: '*.js' });
  assert.strictEqual(r.text, 'Error: the search took longer than 1 seconds and was stopped. Give a narrower folder (path) or pattern.');
  assert.ok(Date.now() - t0 < 2500);
  assert.strictEqual(pids.length, 1);
  assert.ok(await gone(pids[0]), 'the child is gone');
  const g = await tools({ cwd: d, fileSearch: createFileSearch({ spawnImpl: hangSpawn(pids), limitMs: 1000 }) }).call('Grep', { pattern: 'beta' });
  assert.match(g.text, /^Error: the search took longer than 1 seconds/);
});

test('Stop answers within 300 ms and kills the child; Stop while queued never spawns', async () => {
  const pids = [];
  let spawned = 0;
  const spawnImpl = (...a) => { spawned++; return hangSpawn(pids)(...a); };
  const fsr = createFileSearch({ spawnImpl, limitMs: 60000, maxParallel: 1 });
  const c1 = new AbortController(), c2 = new AbortController();
  const p1 = fsr.search('glob', { pattern: '*', base: os.tmpdir(), realMounts: null, limit: 200, full: false }, { signal: c1.signal });
  const p2 = fsr.search('glob', { pattern: '*', base: os.tmpdir(), realMounts: null, limit: 200, full: false }, { signal: c2.signal });
  await sleep(100);
  assert.strictEqual(spawned, 1, 'the second waits for the slot');
  const t0 = Date.now(); c2.abort();
  assert.deepStrictEqual(await p2, { aborted: true });
  assert.ok(Date.now() - t0 < 300);
  const t1 = Date.now(); c1.abort();
  assert.deepStrictEqual(await p1, { aborted: true });
  assert.ok(Date.now() - t1 < 300);
  assert.strictEqual(spawned, 1, 'a Stop while queued never started a child');
  assert.ok(await gone(pids[0]));
  // an already-stopped signal never spawns either
  const c3 = new AbortController(); c3.abort();
  assert.deepStrictEqual(await fsr.search('glob', {}, { signal: c3.signal }), { aborted: true });
  assert.strictEqual(spawned, 1);
  // the slot was freed: a real search runs now
  const ok = await createFileSearch({ maxParallel: 1 }).search('glob', { pattern: '*', base: os.tmpdir(), realMounts: null, limit: 5, full: false });
  assert.strictEqual(ok.ok, true);
  // through the tool: Stop gives the stopped text
  const c4 = new AbortController();
  const t = tools({ cwd: os.tmpdir(), fileSearch: createFileSearch({ spawnImpl: hangSpawn(pids), limitMs: 60000 }) });
  const p4 = t.call('Glob', { pattern: '*' }, { signal: c4.signal });
  setTimeout(() => c4.abort(), 80);
  assert.deepStrictEqual(await p4, { text: 'Stopped by the person.' });
});

test('slots are freed after a timeout: four searches at once with one slot, then three in a row', async () => {
  const d = fixture();
  let n = 0;
  const spawnImpl = (cmd, args, opts) => (n++ === 0 ? spawn(process.execPath, HANG, opts) : spawn(cmd, args, opts));
  const fsr = createFileSearch({ spawnImpl, limitMs: 400, maxParallel: 1 });
  const q = { pattern: '*.py', base: d, realMounts: null, limit: 200, full: false };
  const all = await Promise.all([fsr.search('glob', q), fsr.search('glob', q), fsr.search('glob', q), fsr.search('glob', q)]);
  assert.deepStrictEqual(all[0], { timedOut: true });
  for (const r of all.slice(1)) { assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.header.shown, [path.join(d, 'b.py')]); }
  for (let i = 0; i < 3; i++) assert.strictEqual((await fsr.search('glob', q)).ok, true);
});

test('spawn that throws, a child that errors, a child that dies without a header, output over 40 MB', async () => {
  const q = { pattern: '*', base: os.tmpdir(), realMounts: null, limit: 1, full: false };
  const thrower = createFileSearch({ spawnImpl: () => { throw new Error('no fork'); }, maxParallel: 1 });
  let r = await thrower.search('glob', q);
  assert.strictEqual(r.ok, false); assert.match(r.error, /no fork/);
  r = await thrower.search('glob', q);   // the slot came back
  assert.strictEqual(r.ok, false);
  const dies = createFileSearch({ spawnImpl: (c, a, o) => spawn(process.execPath, ['-e', 'process.exit(3)'], o), maxParallel: 1 });
  assert.deepStrictEqual(await dies.search('glob', q), { ok: false, error: 'the search ended unexpectedly' });
  const silent = createFileSearch({ spawnImpl: (c, a, o) => spawn(process.execPath, ['-e', 'process.exit(0)'], o), maxParallel: 1 });
  assert.deepStrictEqual(await silent.search('glob', q), { ok: false, error: 'the search ended unexpectedly' });
  const noRead = createFileSearch({ spawnImpl: (c, a, o) => spawn(process.execPath, ['-e', 'process.exit(0)'], o), maxParallel: 1 });   // exits before reading stdin: EPIPE must not crash
  for (let i = 0; i < 3; i++) await noRead.search('grep', { pattern: 'x'.repeat(100000) });
  const errs = createFileSearch({ spawnImpl: () => spawn('/definitely/not/a/program', [], { stdio: ['pipe', 'pipe', 'ignore'] }), maxParallel: 1 });
  r = await errs.search('glob', q);
  assert.strictEqual(r.ok, false);
  const flood = createFileSearch({ spawnImpl: (c, a, o) => spawn(process.execPath, ['-e', 'const b=Buffer.alloc(1<<20,97);setInterval(()=>process.stdout.write(b),1)'], o), maxParallel: 1 });
  assert.deepStrictEqual(await flood.search('grep', {}), { ok: false, error: 'the search returned too much; narrow the pattern or the path' });
});

test('memory: a tiny heap gives the memory message and the test process lives on', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'big.txt'), 'x\n'.repeat(5 * 1024 * 1024));
  const fsr = createFileSearch({ heapMb: 16 });
  const r = await fsr.search('grep', { pattern: 'x', target: d, mode: 'content', ctxA: 0, ctxB: 0, showN: true, ci: false, multi: false, globs: [], realMounts: null });
  assert.deepStrictEqual(r, { memory: true });
  const t = tools({ cwd: d, fileSearch: fsr });
  assert.strictEqual((await t.call('Grep', { pattern: 'x', output_mode: 'content' })).text, 'Error: the search found too much to hold in memory and was stopped. Give a narrower folder (path) or pattern.');
  // and a normal heap works with the same instance type
  assert.strictEqual((await tools({ cwd: d, fileSearch: createFileSearch() }).call('Grep', { pattern: 'x', output_mode: 'count' })).text, `${path.join(d, 'big.txt')}:${5 * 1024 * 1024}`);
});

function slowFile() { const d = tmp(); const f = path.join(d, 'slow.txt'); fs.writeFileSync(f, 'a'.repeat(40) + 'b\n'); return f; }
const SLOW = (f) => ({ op: 'grep', heapMb: 512, limitMs: 60000, args: { pattern: '(a+)+$', target: f, mode: 'files_with_matches', ctxA: 0, ctxB: 0, showN: true, ci: false, multi: false, globs: [], realMounts: null } });

test('the real child ends itself when its stdin closes while it works', async () => {
  const f = slowFile();
  const c = spawn(process.execPath, [CHILD_FILE], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(r => c.on('exit', (code, sig) => r({ code, sig })));
  c.stdin.write(JSON.stringify(SLOW(f)) + '\n');
  await sleep(500);
  assert.ok(alive(c.pid), 'still working');
  const t0 = Date.now();
  c.stdin.end();
  await exited;
  assert.ok(Date.now() - t0 < 2000, `ended at once (${Date.now() - t0} ms)`);
});

test('the real child ends itself at limitMs + 2000', async () => {
  const f = slowFile();
  const c = spawn(process.execPath, [CHILD_FILE], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(r => c.on('exit', () => r(Date.now())));
  const t0 = Date.now();
  c.stdin.write(JSON.stringify({ ...SLOW(f), limitMs: 300 }) + '\n');
  const t1 = await exited;
  try { c.stdin.destroy(); } catch {}
  assert.ok(t1 - t0 >= 2000 && t1 - t0 < 6000, `ended after ${t1 - t0} ms`);
});

test('Grep fallback through the child: content, files_with_matches, count, context, multiline, bad regex', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo beta\nthree\nfour\nfive beta\n');
  fs.writeFileSync(path.join(d, 'b.js'), 'const x = beta();\nlet y = 1;\n');
  fs.mkdirSync(path.join(d, 'node_modules')); fs.writeFileSync(path.join(d, 'node_modules', 'n.js'), 'beta\n');
  fs.writeFileSync(path.join(d, 'bin.dat'), Buffer.from([98, 101, 116, 97, 0, 0]));
  const a = path.join(d, 'a.txt'), b = path.join(d, 'b.js');
  const t = tools({ cwd: d, fileSearch: createFileSearch() });
  const G = async (q) => (await t.call('Grep', q)).text;
  assert.deepStrictEqual((await G({ pattern: 'beta' })).split('\n').sort(), [a, b]);
  assert.strictEqual(await G({ pattern: 'beta', output_mode: 'count', path: a }), `${a}:2`);
  assert.strictEqual(await G({ pattern: 'beta', output_mode: 'content', path: a }), `${a}:2:two beta\n--\n${a}:5:five beta`);
  assert.strictEqual(await G({ pattern: 'beta', output_mode: 'content', path: a, '-n': false }), `${a}:two beta\n--\n${a}:five beta`);
  assert.strictEqual(await G({ pattern: 'three', output_mode: 'content', path: a, '-C': 1 }), `${a}-2-two beta\n${a}:3:three\n${a}-4-four`);
  assert.strictEqual(await G({ pattern: 'beta', output_mode: 'content', path: a, '-A': 1 }), `${a}:2:two beta\n${a}-3-three\n--\n${a}:5:five beta`);
  assert.strictEqual(await G({ pattern: 'x = beta', multiline: true }), b);
  assert.strictEqual(await G({ pattern: 'BETA', '-i': true, glob: '*.js' }), b);
  assert.strictEqual(await G({ pattern: 'zzz' }), '(no matches)');
  assert.strictEqual(await G({ pattern: 'beta', output_mode: 'content', path: a, head_limit: 1 }), `${a}:2:two beta\n(2 more; continue with offset: 1)`);
  assert.match(await G({ pattern: '(' }), /^Error: bad regex: Invalid regular expression/);
  assert.strictEqual(await G({ pattern: 'beta', type: 'cobol' }), 'Error: unknown type "cobol"; use a glob instead');
  // a file with a line of text that is only a separator-like line is not confused with "no lines"
  fs.writeFileSync(path.join(d, 'c.txt'), '\n\nq\n\n');
  assert.strictEqual(await G({ pattern: '^$', output_mode: 'count', path: path.join(d, 'c.txt') }), `${path.join(d, 'c.txt')}:3`);
});

test('Stop ends a slow regex in the Grep fallback and the child is gone', async () => {
  const f = slowFile();
  const pids = [];
  const spawnImpl = (c, a, o) => { const ch = spawn(c, a, o); pids.push(ch.pid); return ch; };
  const t = tools({ cwd: path.dirname(f), fileSearch: createFileSearch({ spawnImpl }) });
  const ac = new AbortController();
  const p = t.call('Grep', { pattern: '(a+)+$' }, { signal: ac.signal });
  setTimeout(() => ac.abort(), 400);
  const t0 = Date.now();
  assert.deepStrictEqual(await p, { text: 'Stopped by the person.' });
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(await gone(pids[0]));
});

test('while a slow grep runs in the child, the test process never stands still', async () => {
  const f = slowFile();
  const t = tools({ cwd: path.dirname(f), fileSearch: createFileSearch() });
  let last = Date.now(), maxGap = 0, ticks = 0;
  const iv = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; ticks++; }, 10);
  const ac = new AbortController();
  const p = t.call('Grep', { pattern: '(a+)+$' }, { signal: ac.signal });
  await sleep(1500);
  ac.abort();
  await p;
  clearInterval(iv);
  assert.ok(ticks > 50, `ticks ${ticks}`);
  assert.ok(maxGap < 100, `largest gap ${maxGap} ms`);
});

test('grep fallback: counting a pattern that matches nothing wide (^) ends and counts right', () => {
  const { nodeGrep } = require('../lib/file-search');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'file-search-count-'));
  try {
    const f = path.join(d, 'a.txt'); fs.writeFileSync(f, 'one\ntwo two\n');
    const count = (pattern) => nodeGrep({ pattern, target: d, mode: 'count', ctxA: 0, ctxB: 0, showN: true, ci: false, multi: true });
    assert.deepStrictEqual(count('^'), [`${f}:1`]);
    assert.deepStrictEqual(count('x*'), [`${f}:${'one\ntwo two\n'.length + 1}`]);
    assert.deepStrictEqual(count('two'), [`${f}:2`]);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('grep fallback in a box: a file that becomes a link out of it after the walk is not read', () => {
  const { nodeGrep } = require('../lib/file-search');
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-search-swap-')));
  const openSync = fs.openSync;
  try {
    const box = path.join(d, 'box'), sub = path.join(box, 'sub'), out = path.join(d, 'out');
    fs.mkdirSync(sub, { recursive: true }); fs.mkdirSync(out);
    fs.writeFileSync(path.join(box, 'keep.txt'), 'needle inside\n');
    fs.writeFileSync(path.join(box, 'swap.txt'), 'needle before\n');
    fs.writeFileSync(path.join(sub, 'deep.txt'), 'needle before\n');
    fs.writeFileSync(path.join(out, 'swap.txt'), 'needle outside\n');
    fs.writeFileSync(path.join(out, 'deep.txt'), 'needle outside\n');
    let swapped = false;
    fs.openSync = (...a) => {   // the first open comes after the whole walk: swap a file and a folder just before it
      if (!swapped) {
        swapped = true;
        fs.renameSync(path.join(box, 'swap.txt'), path.join(d, 'old.txt')); fs.symlinkSync(path.join(out, 'swap.txt'), path.join(box, 'swap.txt'));
        fs.renameSync(sub, path.join(d, 'oldsub')); fs.symlinkSync(out, sub);
      }
      return openSync(...a);
    };
    const lines = nodeGrep({ pattern: 'needle', target: box, mode: 'content', ctxA: 0, ctxB: 0, showN: false, ci: false, multi: false, realMounts: [box] });
    assert.ok(swapped);
    assert.deepStrictEqual(lines, [`${path.join(box, 'keep.txt')}:needle inside`]);
  } finally { fs.openSync = openSync; fs.rmSync(d, { recursive: true, force: true }); }
});

test('openedInside: an outside file stays outside when its name points back into the box, on every system', () => {
  const { openedInside } = require('../lib/file-search');
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-search-opened-')));
  const fds = [];
  try {
    const box = path.join(d, 'box'), f = path.join(box, 'a.txt'), out = path.join(d, 'out.txt');
    fs.mkdirSync(box); fs.writeFileSync(out, 'outside'); fs.symlinkSync(out, f);
    const bad = fs.openSync(f, 'r'); fds.push(bad);
    fs.renameSync(f, path.join(d, 'link')); fs.writeFileSync(f, 'inside');   // the name is an honest file in the box again
    const good = fs.openSync(f, 'r'); fds.push(good);
    for (const p of [process.platform, 'darwin']) {
      assert.strictEqual(openedInside(bad, f, [box], p), false, p);
      assert.strictEqual(openedInside(good, f, [box], p), true, p);
    }
  } finally { fds.forEach(x => fs.closeSync(x)); fs.rmSync(d, { recursive: true, force: true }); }
});
