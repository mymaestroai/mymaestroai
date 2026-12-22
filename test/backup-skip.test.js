'use strict';
delete process.env.CLAUDE_CONFIG_DIR;   // these tests build their own home; the runner's sealed Claude folder must not replace <home>/.claude
// Folders a backup leaves out (lib/backup/skip-rules.js, collect.js, create.js, restore.js): packages, caches and Python
// environments that can be made again, and folders marked .nobackup / CACHEDIR.TAG; never the hub's records, agents'
// records and memory, or the medical, legal, users and recordings folders. Throwaway installs only.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const keys = require('../lib/backup/keys');
const places = require('../lib/backup/places');
const { createBackup } = require('../lib/backup/create');
const restore = require('../lib/backup/restore');
const apply = require('../lib/backup/apply');
const skipRules = require('../lib/backup/skip-rules');
const { makeInstall, memSettings, w } = require('./helpers/backup-fixture');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-skip-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PW = 'skip test passphrase';
const SIG = skipRules.TAG_SIGNATURE;
const TAG = `${SIG}\n# made by a tool\n`;

async function backup(name, setup, { skipRebuildable } = {}) {
  const inst = makeInstall(TMP, name);
  setup(inst);
  const settings = memSettings();
  await keys.setup(PW, { settings, logN: 15 });
  if (skipRebuildable === false) settings.update({ backup: { ...settings.obj.backup, skipRebuildable: false } });
  const r = await createBackup({ ...inst, platform: 'linux', _holdBoxes: () => () => {}, settings, places: [places.localPlace(inst.hubHome)], hub: { version: '5.8.1' } });
  const paths = new Set(r.manifest.entries.map(e => e.path));
  const skipped = new Map(r.manifest.skipped.map(s => [s.path, s]));
  return { inst, r, paths, skipped, m: r.manifest };
}
// a venv as `python -m venv` makes it on Linux
const venv = (dir) => { w(path.join(dir, 'pyvenv.cfg'), 'home = /usr/bin'); w(path.join(dir, 'bin', 'python'), 'x'); w(path.join(dir, 'bin', 'activate'), 'x'); w(path.join(dir, 'lib', 'python3.12', 'site-packages', 'a.py'), 'x'); };
const ignoredPaths = (m) => m.skipped.filter(s => s.kind === 'marker').map(s => s.path);

function fixture({ hubHome, root }) {
  const ws = path.join(root, 'workspaces', 'doc'), sh = path.join(hubHome, 'share', 'common');
  for (const f of ['SOUL.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md']) w(path.join(ws, f), f);
  w(path.join(ws, 'proj', 'app.js'), 'work');
  w(path.join(ws, 'proj', 'node_modules', 'pkg', 'index.js'), 'x'.repeat(100));
  w(path.join(ws, 'proj', '__pycache__', 'a.pyc'), 'c');
  w(path.join(ws, 'proj', '.cache', 'c.bin'), 'c');
  venv(path.join(ws, 'one', 'venv'));   // conventional names in different parent folders, since a bare name is skipped only by its whole name
  w(path.join(ws, 'miniconda3', 'conda-meta', 'history'), 'h'); w(path.join(ws, 'miniconda3', 'bin', 'x'), 'x');
  w(path.join(ws, 'conda2', 'conda-meta', 'other.json'), '{}'); w(path.join(ws, 'conda2', 'keep.txt'), 'k');
  venv(path.join(ws, 'mixed')); w(path.join(ws, 'mixed', 'work.py'), 'my work');   // `python -m venv .` in a project
  w(path.join(ws, 'cfgreal'), 'home = /usr/bin');
  fs.mkdirSync(path.join(ws, 'linkcfg', 'bin'), { recursive: true }); w(path.join(ws, 'linkcfg', 'x.txt'), 'x');
  fs.symlinkSync(path.join(ws, 'cfgreal'), path.join(ws, 'linkcfg', 'pyvenv.cfg'));
  w(path.join(ws, 'nb', '.nobackup'), ''); w(path.join(ws, 'nb', 'f.txt'), 'gone');
  w(path.join(ws, 'ct', 'CACHEDIR.TAG'), TAG); w(path.join(ws, 'ct', 'f.txt'), 'gone');
  w(path.join(ws, 'badct', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc54\n'); w(path.join(ws, 'badct', 'f.txt'), 'kept');
  w(path.join(ws, 'lnb', 'f.txt'), 'kept'); w(path.join(ws, 'realnb'), '');
  fs.symlinkSync(path.join(ws, 'realnb'), path.join(ws, 'lnb', '.nobackup'));
  w(path.join(ws, 'lct', 'f.txt'), 'kept'); fs.symlinkSync(path.join(ws, 'ct', 'CACHEDIR.TAG'), path.join(ws, 'lct', 'CACHEDIR.TAG'));
  w(path.join(ws, 'sib', 'f.txt'), 'sibling');
  w(path.join(sh, 'tool', 'node_modules', 'p', 'i.js'), 'x'); w(path.join(sh, 'tool', 'main.js'), 'm');
  venv(path.join(sh, 'two', 'venv')); w(path.join(sh, 'c1', '__pycache__', 'a'), 'x'); w(path.join(sh, 'c2', '.cache', 'a'), 'x');
  w(path.join(sh, 'nb2', '.nobackup'), ''); w(path.join(sh, 'nb2', 'f.txt'), 'gone');
  w(path.join(sh, 'ct2', 'CACHEDIR.TAG'), TAG); w(path.join(sh, 'ct2', 'f.txt'), 'gone');
  // always backed up
  w(path.join(ws, 'records', 'node_modules', 'p.js'), 'keep'); w(path.join(ws, 'memory', 'node_modules', 'p.js'), 'keep');
  w(path.join(hubHome, 'medical', 'patients', 'node_modules', 'p.js'), 'keep');
  venv(path.join(ws, 'records', 'env'));
}
const MARKER_HOMES = (hubHome, root) => [
  path.join(root, 'workspaces'), path.join(root, 'workspaces', 'doc'), path.join(root, 'workspaces', 'doc', 'records'),
  path.join(root, 'workspaces', 'doc', 'records', 'sub'), path.join(root, 'workspaces', 'doc', 'memory'),
  path.join(hubHome, 'share'), path.join(hubHome, 'share', 'common'), path.join(root, 'data'), path.join(root, 'data', 'sub'),
  path.join(hubHome, 'medical', 'patients'), path.join(hubHome, 'legal', 'x'), path.join(hubHome, 'users', 'u_1', 'files'), path.join(hubHome, 'call-recordings'),
];

test('area: open, top and protected folders', () => {
  const t = (a, x) => assert.strictEqual(skipRules.area(a), x, a);
  for (const a of ['workspaces/doc/x', 'workspaces/doc/x/y/z', 'workspaces/doc/Notes', 'home/share/c/x', 'home/share/c/x/y']) t(a, 'open');
  t('home/share/c', 'top');
  for (const a of ['data', 'data/sub', 'workspaces', 'workspaces/doc', 'workspaces/doc/records', 'workspaces/doc/Records/a', 'workspaces/doc/MEMORY', 'workspaces/doc/memory/a/b',
    'home', 'home/share', 'home/users', 'home/users/u/x', 'home/medical', 'home/medical/x', 'home/legal/x', 'home/call-recordings', 'home/call-recordings/a', 'env', 'external/claude', 'other', '', 'home/share//x']) t(a, 'protected');
  t(undefined, 'protected');
});

test('decide: the rules, directly, on a throwaway folder', () => {
  const base = fs.mkdtempSync(path.join(TMP, 'dec-'));
  const mk = (rel, files = {}) => { const d = path.join(base, rel); fs.mkdirSync(d, { recursive: true }); for (const [n, s] of Object.entries(files)) w(path.join(d, n), s); return { abs: d, names: fs.readdirSync(d).sort() }; };
  const d = (rel, arch, files) => skipRules.decide({ ...mk(rel, files), arch });
  assert.strictEqual(d('a/node_modules', 'workspaces/doc/p/node_modules').code, 'node_modules');
  assert.strictEqual(d('a/Node_Modules', 'workspaces/doc/p/Node_Modules'), null, 'exact name only');
  assert.strictEqual(d('b/node_modules', 'workspaces/doc/records/node_modules'), null);
  assert.strictEqual(d('b2/node_modules', 'data/node_modules'), null);
  assert.deepStrictEqual(d('c/.nobackup-x', 'workspaces/doc/p/x', { 'f.txt': 'a' }), null);
  assert.deepStrictEqual(d('e/x', 'workspaces/doc/p/x', { '.nobackup': 'anything at all' }).code, 'nobackup');
  assert.strictEqual(d('f/x', 'workspaces/doc/p/x', { 'CACHEDIR.TAG': SIG }).code, 'cachedir', 'the signature alone is enough');
  assert.strictEqual(d('g/x', 'workspaces/doc/p/x', { 'CACHEDIR.TAG': SIG.slice(0, 42) }), null, 'too short');
  assert.deepStrictEqual(d('h/x', 'workspaces/doc/records', { '.nobackup': '' }), { ignored: [{ marker: '.nobackup', why: 'marker ignored: this folder is always backed up' }] });
  assert.strictEqual(d('i/x', 'home/share/c', { '.nobackup': '' }).ignored.length, 1, 'markers never apply at the top');
  assert.strictEqual(skipRules.decide({ abs: path.join(base, 'none'), arch: 'workspaces/doc/x', names: ['.nobackup'] }), null, 'an error is not a skip');
});

test('rebuildable folders and markers in workspaces/<agent>/x and home/share/<a>/x are left out; the rest is kept', async () => {
  const { paths, skipped, m, inst } = await backup('rules', fixture);
  const gone = ['workspaces/doc/proj/node_modules', 'workspaces/doc/proj/__pycache__', 'workspaces/doc/proj/.cache', 'workspaces/doc/one/venv', 'workspaces/doc/miniconda3', 'workspaces/doc/nb', 'workspaces/doc/ct',
    'home/share/common/tool/node_modules', 'home/share/common/two/venv', 'home/share/common/c1/__pycache__', 'home/share/common/c2/.cache', 'home/share/common/nb2', 'home/share/common/ct2'];
  const codes = { 'workspaces/doc/proj/node_modules': 'node_modules', 'workspaces/doc/proj/__pycache__': 'cache', 'workspaces/doc/proj/.cache': 'cache', 'workspaces/doc/one/venv': 'venv', 'workspaces/doc/miniconda3': 'conda', 'workspaces/doc/nb': 'nobackup', 'workspaces/doc/ct': 'cachedir', 'home/share/common/two/venv': 'venv' };
  for (const g of gone) {
    assert.ok(!paths.has(g) && ![...paths].some(p => p.startsWith(`${g}/`)), `${g} is not in the archive`);
    const s = skipped.get(g);
    assert.ok(s && s.kind === 'folder' && typeof s.why === 'string' && s.why.length, `${g} is named`);
    if (codes[g]) assert.strictEqual(s.code, codes[g], g);
  }
  assert.strictEqual(skipped.get('workspaces/doc/one/venv').why, 'a Python environment that can be made again');
  assert.strictEqual(skipped.get('workspaces/doc/nb').why, 'marked .nobackup');
  assert.strictEqual(skipped.get('workspaces/doc/ct').why, 'marked as a cache (CACHEDIR.TAG)');
  assert.strictEqual(skipped.get('workspaces/doc/proj/node_modules').why, 'packages that can be installed again');
  for (const k of ['workspaces/doc/proj/app.js', 'workspaces/doc/proj', 'workspaces/doc/sib/f.txt', 'home/share/common/tool/main.js', 'home/share/common/f.txt',
    'workspaces/doc/conda2/keep.txt', 'workspaces/doc/conda2/conda-meta/other.json', 'workspaces/doc/badct/f.txt', 'workspaces/doc/badct/CACHEDIR.TAG']) assert.ok(paths.has(k), `${k} is kept`);
  for (const f of ['SOUL.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md']) assert.ok(paths.has(`workspaces/doc/${f}`), f);
  // a bad signature and a plain neighbour are not marked at all
  assert.ok(!skipped.has('workspaces/doc/badct') && !skipped.has('workspaces/doc/badct/CACHEDIR.TAG') && !skipped.has('workspaces/doc/sib'));
  assert.deepStrictEqual(m.skipped.filter(s => !s.kind), [], 'no file-level entries here');
  assert.ok(fs.existsSync(path.join(inst.root, 'workspaces', 'doc', 'proj', 'node_modules', 'pkg', 'index.js')), 'the live folder is untouched');
});

test('a venv directly at home/share/<a> is kept (top), and a marker there is not honoured', async () => {
  const { paths, skipped } = await backup('top', ({ hubHome }) => {
    venv(path.join(hubHome, 'share', 'envtop'));
    w(path.join(hubHome, 'share', 'nbtop', '.nobackup'), ''); w(path.join(hubHome, 'share', 'nbtop', 'f.txt'), 'kept');
  });
  assert.ok(!skipped.has('home/share/envtop'));
  assert.ok(paths.has('home/share/envtop/pyvenv.cfg') && paths.has('home/share/envtop/bin/activate'));
  assert.ok(paths.has('home/share/nbtop/f.txt') && paths.has('home/share/nbtop/.nobackup'));
  assert.strictEqual(skipped.get('home/share/nbtop/.nobackup').kind, 'marker');
});

test('a project that holds other things beside pyvenv.cfg is not a venv; a linked pyvenv.cfg is not one either; conda needs its history', async () => {
  const { paths, skipped } = await backup('notvenv', fixture);
  assert.ok(!skipped.has('workspaces/doc/mixed'), 'mixed project kept');
  assert.ok(paths.has('workspaces/doc/mixed/work.py') && paths.has('workspaces/doc/mixed/pyvenv.cfg'));
  assert.ok(!skipped.has('workspaces/doc/linkcfg') && paths.has('workspaces/doc/linkcfg/x.txt'));
  assert.ok(!skipped.has('workspaces/doc/conda2') && paths.has('workspaces/doc/conda2/keep.txt'));
});

test('markers that are links are never honoured and are logged', async () => {
  const { paths, skipped } = await backup('linkmarks', fixture);
  for (const d of ['lnb', 'lct']) assert.ok(!skipped.has(`workspaces/doc/${d}`) && paths.has(`workspaces/doc/${d}/f.txt`), d);
  assert.strictEqual(skipped.get('workspaces/doc/lnb/.nobackup').why, 'marker ignored: it is a link');
  assert.strictEqual(skipped.get('workspaces/doc/lct/CACHEDIR.TAG').why, 'marker ignored: it is a link');
  assert.strictEqual(skipped.get('workspaces/doc/lnb/.nobackup').kind, 'marker');
});

test('markers in always-backed-up folders are ignored, logged, and nothing is left out', async () => {
  let homes;
  const { paths, skipped, m } = await backup('prot', (inst) => {
    fixture(inst);
    homes = MARKER_HOMES(inst.hubHome, inst.root);
    for (const h of homes) { w(path.join(h, '.nobackup'), ''); w(path.join(h, 'keep.txt'), 'kept'); w(path.join(h, 'CACHEDIR.TAG'), TAG); }
    w(path.join(inst.root, 'workspaces', 'doc', 'records', 'sub', 'node_modules', 'q.js'), 'keep');
  });
  const logged = new Set(ignoredPaths(m));
  for (const h of homes) {
    // archive path of each folder
    const rel = (() => { for (const [pre, to] of [[path.join(TMP, 'prot', 'app', 'data'), 'data'], [path.join(TMP, 'prot', 'app', 'workspaces'), 'workspaces'], [path.join(TMP, 'prot'), 'home']]) if (h === pre || h.startsWith(pre + path.sep)) return to + h.slice(pre.length).split(path.sep).join('/'); })();
    for (const mk of ['.nobackup', 'CACHEDIR.TAG']) {
      assert.ok(logged.has(`${rel}/${mk}`), `${rel}/${mk} logged`);
      assert.ok(paths.has(`${rel}/${mk}`) && paths.has(`${rel}/keep.txt`), `${rel} backed up with its marker`);
    }
    assert.ok(!skipped.has(rel), `${rel} not skipped`);
  }
  for (const k of ['workspaces/doc/records/node_modules/p.js', 'workspaces/doc/records/sub/node_modules/q.js', 'workspaces/doc/memory/node_modules/p.js', 'home/medical/patients/node_modules/p.js', 'workspaces/doc/records/env/pyvenv.cfg']) assert.ok(paths.has(k), k);
  assert.ok(m.skipped.every(s => s.kind === 'marker' || s.kind === 'folder'));
});

test('a link into a skipped folder lands in linksOutside (also from data/) and the backup prepares', async () => {
  const { inst, r, paths } = await backup('links', (i) => {
    fixture(i);
    const ws = path.join(i.root, 'workspaces', 'doc');
    fs.symlinkSync(path.join(ws, 'proj', 'node_modules'), path.join(ws, 'ln-abs'));
    fs.symlinkSync('proj/node_modules/pkg/index.js', path.join(ws, 'ln-rel'));
    fs.symlinkSync(path.join(ws, 'proj', 'app.js'), path.join(ws, 'ln-ok'));
    fs.symlinkSync(path.join(ws, 'one', 'venv'), path.join(i.root, 'data', 'ln-data'));
  });
  const out = new Map(r.manifest.linksOutside.map(l => [l.path, l.target]));
  const ws = path.join(inst.root, 'workspaces', 'doc');
  assert.strictEqual(out.get('workspaces/doc/ln-abs'), path.join(ws, 'proj', 'node_modules'));
  assert.strictEqual(out.get('workspaces/doc/ln-rel'), 'proj/node_modules/pkg/index.js');
  assert.strictEqual(out.get('data/ln-data'), path.join(ws, 'one', 'venv'));
  for (const p of ['workspaces/doc/ln-abs', 'workspaces/doc/ln-rel', 'data/ln-data']) assert.ok(!paths.has(p), `${p} has no entry`);
  assert.ok(paths.has('workspaces/doc/ln-ok'), 'a link to something kept stays');
  const p = await restore.prepare({ file: r.places[0].file, password: PW, ...inst, platform: 'linux', mode: 'existing' });
  assert.ok(p.id);
});

test('scale: 3,000 skipped __pycache__ folders and 300 links into them; each folder listed once with bytes, every link outside', async () => {
  const N = 3000, L = 300;
  const { r, paths, m } = await backup('scale', (i) => {
    fixture(i);
    const code = path.join(i.hubHome, 'share', 'a', 'code');
    for (let k = 0; k < N; k++) w(path.join(code, `p${k}`, '__pycache__', 'm.pyc'), 'abcd');
    for (let k = 0; k < L; k++) { const d = path.join(i.hubHome, 'share', 'a', 'links'); fs.mkdirSync(d, { recursive: true }); fs.symlinkSync(`../code/p${k}/__pycache__/m.pyc`, path.join(d, `ln${k}`)); }
    w(path.join(i.hubHome, 'share', 'a', 'links', 'keep.txt'), 'k');
  });
  const folders = m.skipped.filter(s => s.kind === 'folder' && /^home\/share\/a\/code\/p\d+\/__pycache__$/.test(s.path));
  assert.strictEqual(folders.length, N);
  assert.strictEqual(new Set(folders.map(f => f.path)).size, N);
  assert.ok(folders.every(f => f.bytes === 4 && f.files === 1), 'every folder has its size');
  const out = new Set(m.linksOutside.map(l => l.path));
  assert.strictEqual(m.linksOutside.filter(l => l.path.startsWith('home/share/a/links/ln')).length, L);
  for (let k = 0; k < L; k++) { assert.ok(out.has(`home/share/a/links/ln${k}`)); assert.ok(!paths.has(`home/share/a/links/ln${k}`)); }
  assert.ok(paths.has('home/share/a/links/keep.txt'));
  assert.ok(r.id);
});

test('a link whose target only starts with a skipped folder\'s name stays a normal link', async () => {
  const { paths, m } = await backup('prefix', (i) => {
    fixture(i);
    const a = path.join(i.hubHome, 'share', 'a', 'x');
    w(path.join(a, 'runs', '.nobackup'), ''); w(path.join(a, 'runs', 'f.txt'), 'gone');
    w(path.join(a, 'runs2', 'y'), 'kept');
    fs.symlinkSync(path.join(a, 'runs2', 'y'), path.join(a, 'ln-prefix'));
    fs.symlinkSync(path.join(a, 'runs', 'f.txt'), path.join(a, 'ln-inside'));
  });
  assert.ok(m.skipped.some(s => s.kind === 'folder' && s.path === 'home/share/a/x/runs'), 'runs is skipped');
  assert.ok(paths.has('home/share/a/x/ln-prefix'), 'the prefix link stays an entry');
  assert.ok(!m.linksOutside.some(l => l.path === 'home/share/a/x/ln-prefix'));
  assert.ok(m.linksOutside.some(l => l.path === 'home/share/a/x/ln-inside'));
});

test('switch off: everything is backed up and no marker lines are written', async () => {
  const { paths, m, r, inst } = await backup('off', (i) => { fixture(i); w(path.join(i.root, 'data', 'sub', '.nobackup'), ''); }, { skipRebuildable: false });
  for (const k of ['workspaces/doc/proj/node_modules/pkg/index.js', 'workspaces/doc/one/venv/pyvenv.cfg', 'workspaces/doc/nb/f.txt', 'workspaces/doc/ct/f.txt', 'home/share/common/two/venv/bin/python', 'workspaces/doc/miniconda3/conda-meta/history']) assert.ok(paths.has(k), k);
  assert.deepStrictEqual(m.skipped, []);
  assert.strictEqual(r.skippedFolders, null);
  const rec = places.index(inst.root).find(b => b.id === r.id);
  assert.ok(!('skippedFolders' in rec));
});

test('sizes in the manifest, summary in the index and the result; the index count stays file-level only', async () => {
  const { r, inst, m } = await backup('sizes', fixture);
  const nm = m.skipped.find(s => s.path === 'workspaces/doc/proj/node_modules');
  assert.strictEqual(nm.bytes, 100); assert.strictEqual(nm.files, 1); assert.ok(!('atLeast' in nm));
  const rec = places.index(inst.root).find(b => b.id === r.id);
  assert.strictEqual(rec.skipped, 0, 'folders and markers are not file-level skips');
  const s = rec.skippedFolders;
  assert.strictEqual(s.folders, m.skipped.filter(x => x.kind === 'folder').length);
  assert.ok(s.folders >= 10 && s.bytes >= 100 && s.atLeast === false && s.markersIgnored >= 2);
  assert.ok(s.top.length <= 100 && s.top[0].bytes >= s.top[s.top.length - 1].bytes);
  assert.ok(s.top.every(t => typeof t.path === 'string' && typeof t.why === 'string' && typeof t.bytes === 'number'));
  assert.deepStrictEqual(r.skippedFolders, s);
});

test('measure: sums plain files, never follows links, and says "at least" when the budget runs out', async () => {
  const base = fs.mkdtempSync(path.join(TMP, 'meas-'));
  const a = path.join(base, 'a'), b = path.join(base, 'b');
  for (let i = 0; i < 150; i++) w(path.join(a, 'd1', `f${i}`), 'x'.repeat(10));
  w(path.join(a, 'd2', 'g'), 'yy'); w(path.join(b, 'h'), 'zzz');
  fs.symlinkSync(b, path.join(a, 'link-to-b')); fs.symlinkSync(path.join(b, 'h'), path.join(a, 'link-to-h'));
  const [ra, rb, rn] = await skipRules.measure([{ abs: a }, { abs: b }, { abs: path.join(base, 'missing') }]);
  assert.deepStrictEqual(ra, { bytes: 1502, files: 151, atLeast: false });
  assert.deepStrictEqual(rb, { bytes: 3, files: 1, atLeast: false });
  assert.deepStrictEqual(rn, { bytes: 0, files: 0, atLeast: true }, 'a folder that is gone cannot be counted: "at least"');
  const [c, d] = await skipRules.measure([{ abs: a }, { abs: b }], { maxEntries: 1 });
  assert.strictEqual(c.atLeast, true); assert.deepStrictEqual(d, { bytes: 0, files: 0, atLeast: true });
  const late = await skipRules.measure([{ abs: a }, { abs: b }], { maxMs: -1 });
  assert.ok(late.every(x => x.atLeast === true && x.bytes === 0));
  assert.deepStrictEqual(await skipRules.measure(null), []);
});

test('summarize and fileLevel cope with junk and hostile lists', () => {
  const junk = [null, 5, 'x', [], { kind: 'folder' }, { kind: 'folder', path: 'a', bytes: NaN }, { kind: 'folder', path: 'b', bytes: Infinity }, { kind: 'folder', path: 'c', bytes: '9' },
    { kind: 'folder', path: 'd', bytes: 10, why: 7, atLeast: true }, { kind: 'folder', path: 'e', bytes: -4 }, { kind: 'marker', path: 'm', why: 'w' }, { kind: 'marker' }, { path: 'file', why: 'x' }];
  const s = skipRules.summarize(junk);
  assert.strictEqual(s.folders, 5); assert.strictEqual(s.bytes, 10); assert.strictEqual(s.atLeast, true); assert.strictEqual(s.markersIgnored, 1);
  assert.strictEqual(s.top[0].path, 'd'); assert.strictEqual(s.top[0].why, ''); assert.strictEqual(s.top[0].atLeast, true);
  assert.ok(s.top.slice(1).every(t => t.bytes === 0 && !('atLeast' in t)));
  for (const bad of [undefined, null, {}, 'x', 7]) assert.deepStrictEqual(skipRules.summarize(bad), { folders: 0, bytes: 0, atLeast: false, markersIgnored: 0, top: [] });
  assert.deepStrictEqual(skipRules.fileLevel(junk).filter(e => e && typeof e === 'object' && !Array.isArray(e)), [{ path: 'file', why: 'x' }]);
  const many = Array.from({ length: 150 }, (_, i) => ({ kind: 'folder', path: `p${i}`, bytes: i }));
  const t = skipRules.summarize(many);
  assert.strictEqual(t.top.length, 100); assert.strictEqual(t.folders, 150); assert.strictEqual(t.top[0].bytes, 149);
});

test('create, prepare, confirm and restore at start: normal files come back, the skipped folder does not', async () => {
  const inst = makeInstall(TMP, 'cycle');
  fixture(inst);
  const settings = memSettings();
  await keys.setup(PW, { settings, logN: 15 });
  const r = await createBackup({ ...inst, platform: 'linux', _holdBoxes: () => () => {}, settings, places: [places.localPlace(inst.hubHome)], hub: { version: '5.8.1' } });
  w(path.join(inst.root, 'workspaces', 'doc', 'after.md'), 'made after the backup');
  const p = await restore.prepare({ file: r.places[0].file, password: PW, ...inst, platform: 'linux', mode: 'existing' });
  assert.ok(p.report.skippedFolders.folders >= 10);
  assert.deepStrictEqual(p.report.skipped, []);
  apply.confirm({ ...inst, platform: 'linux', id: p.id });
  assert.strictEqual(apply.applyAtBoot({ root: inst.root }).state, 'applied');
  const ws = path.join(inst.root, 'workspaces', 'doc');
  assert.strictEqual(fs.readFileSync(path.join(ws, 'proj', 'app.js'), 'utf8'), 'work');
  assert.strictEqual(fs.readFileSync(path.join(ws, 'SOUL.md'), 'utf8'), 'SOUL.md');
  assert.strictEqual(fs.readFileSync(path.join(ws, 'records', 'node_modules', 'p.js'), 'utf8'), 'keep');
  assert.ok(!fs.existsSync(path.join(ws, 'proj', 'node_modules')), 'the skipped folder is not brought back');
  assert.ok(!fs.existsSync(path.join(ws, 'one', 'venv')));
  assert.ok(!fs.existsSync(path.join(ws, 'after.md')));
});

// ── environments: the layout, the name and the area all have to fit; anything else is somebody's work ──
const dec = (abs, arch) => skipRules.decide({ abs, arch, names: fs.readdirSync(abs).sort() });
const mkdir = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return d; };

test('decide: venv names and places: .venv, venv, virtualenv, .virtualenv, env and .venvs/hf are skipped; a perfect layout whose name is its own (proj, simvenv, cnc-venv, venv-x, venv-tools, environment-model, envelope, my-conda-notes, mamba-study, Mamba1) is kept', () => {
  const base = fs.mkdtempSync(path.join(TMP, 'venvn-'));
  for (const rel of ['.venv', 'venv', 'virtualenv', '.virtualenv', 'env', '.venvs/hf']) {
    const d = path.join(base, rel); venv(d);
    assert.strictEqual((dec(d, 'workspaces/doc/p/x') || {}).code, 'venv', rel);
  }
  for (const rel of ['proj', 'simvenv', 'cnc-venv', 'venv-x', 'venv-tools', 'environment-model', 'envelope', 'my-conda-notes', 'mamba-study', 'Mamba1']) {
    const d = path.join(base, rel); venv(d);
    assert.strictEqual(dec(d, 'workspaces/doc/p/x'), null, `${rel}: the name is its own or only holds a word, so it may be somebody's work`);
  }
  const top = path.join(base, 'topenv'); venv(top);
  assert.strictEqual(dec(top, 'home/share/a'), null, 'never at the top');
  assert.strictEqual(dec(path.join(base, 'venv'), 'workspaces/doc/records/venv'), null, 'never in records');
});

test('decide: a venv with anything else is kept (extra lib folder, no bin/activate, Lib/Scripts spelling, project scripts)', () => {
  const base = fs.mkdtempSync(path.join(TMP, 'venvk-'));
  const a = path.join(base, 'a-venv'); venv(a); mkdir(a, 'lib', 'mycode');
  assert.strictEqual(dec(a, 'workspaces/doc/a-venv'), null, 'extra folder in lib');
  const b = path.join(base, 'b-venv'); venv(b); fs.unlinkSync(path.join(b, 'bin', 'activate'));
  assert.strictEqual(dec(b, 'workspaces/doc/b-venv'), null, 'no bin/activate');
  const c = path.join(base, 'c-venv'); w(path.join(c, 'pyvenv.cfg'), 'x'); w(path.join(c, 'Scripts', 'activate'), 'x'); w(path.join(c, 'Lib', 'site-packages', 'a'), 'x');
  assert.strictEqual(dec(c, 'workspaces/doc/c-venv'), null, 'Windows spelling on Linux');
  const d = path.join(base, 'd-venv'); venv(d); w(path.join(d, 'scripts', 'train.py'), 'work');
  assert.strictEqual(dec(d, 'workspaces/doc/d-venv'), null, 'scripts (lower case) is a project folder');
  const e = path.join(base, 'e-venv'); venv(e); fs.rmSync(path.join(e, 'lib', 'python3.12'), { recursive: true }); w(path.join(e, 'lib', 'libx.so.1'), 'x');
  assert.strictEqual(dec(e, 'workspaces/doc/e-venv'), null, 'no python folder in lib');
  const f = path.join(base, 'f-venv'); venv(f); fs.rmSync(path.join(f, 'bin', 'activate')); fs.symlinkSync('/etc/passwd', path.join(f, 'bin', 'activate'));
  assert.strictEqual(dec(f, 'workspaces/doc/f-venv'), null, 'activate is a link');
  const g = path.join(base, 'g-venv'); venv(g); w(path.join(g, 'lib', 'libz.so.1.2'), 'x'); mkdir(g, 'lib', 'pkgconfig'); mkdir(g, 'lib', 'pypy3.10');
  assert.strictEqual(dec(g, 'workspaces/doc/g-venv'), null, 'the layout is fine (native libs, pkgconfig and pypy), but g-venv is a name of its own, so it is somebody\'s work');
  const h = path.join(base, 'h', 'venv'); venv(h); w(path.join(h, 'lib', 'libz.so.1.2'), 'x'); mkdir(h, 'lib', 'pkgconfig'); mkdir(h, 'lib', 'pypy3.10');
  assert.strictEqual((dec(h, 'workspaces/doc/h/venv') || {}).code, 'venv', 'the same layout named venv: native libs, pkgconfig and pypy are fine');
});

test('decide: conda environments: clean ones are skipped by name (env, miniconda3) or under envs/; work beside the history or a name that only holds a word is kept', () => {
  const base = fs.mkdtempSync(path.join(TMP, 'conda-'));
  const conda = (d, extra = {}) => { w(path.join(d, 'conda-meta', 'history'), 'h'); w(path.join(d, 'bin', 'python'), 'x'); w(path.join(d, 'lib', 'libx.so'), 'x'); mkdir(d, 'x86_64-conda-linux-gnu'); for (const [n, c] of Object.entries(extra)) w(path.join(d, n), c); return d; };
  assert.strictEqual((dec(conda(path.join(base, 'env')), 'workspaces/doc/env') || {}).code, 'conda');
  assert.strictEqual((dec(conda(path.join(base, 'miniconda3')), 'workspaces/doc/miniconda3') || {}).code, 'conda', 'a name a tool makes');
  assert.strictEqual((dec(conda(path.join(base, 'envs', 'py311')), 'workspaces/doc/envs/py311') || {}).code, 'conda', 'under envs/');
  assert.strictEqual(dec(conda(path.join(base, 'proj')), 'workspaces/doc/proj'), null, 'name does not say environment');
  assert.strictEqual(dec(conda(path.join(base, 'conda-notes')), 'workspaces/doc/conda-notes'), null, 'the name only holds a word');
  assert.strictEqual(dec(conda(path.join(base, 'conda-env'), { 'analysis.ipynb': '{}' }), 'workspaces/doc/conda-env'), null, 'a notebook at its top');
  assert.strictEqual(dec(conda(path.join(base, 'conda-top')), 'home/share/conda-top'), null, 'never at the top');
});

test('a conda-meta/history beside an owner document (in a project, at home/share/<a>, and in a conda-env folder) is kept and restored whole', async () => {
  const inst = makeInstall(TMP, 'condakeep');
  const sh = path.join(inst.hubHome, 'share', 'a'), ws = path.join(inst.root, 'workspaces', 'doc');
  const mkc = (d) => { w(path.join(d, 'conda-meta', 'history'), 'h'); w(path.join(d, 'bin', 'x'), 'x'); };
  mkc(path.join(sh, 'myproject')); w(path.join(sh, 'myproject', 'notes.md'), 'project notes');
  mkc(sh); w(path.join(sh, 'owner.md'), 'top document');
  mkc(path.join(ws, 'conda-env')); w(path.join(ws, 'conda-env', 'notebook.ipynb'), 'nb');
  mkc(path.join(ws, 'envs', 'clean')); mkdir(ws, 'envs', 'clean', 'lib');
  w(path.join(ws, 'proj', 'scripts', 'train.py'), 'train'); w(path.join(ws, 'proj', 'pyvenv.cfg'), 'home = /usr/bin');
  w(path.join(ws, 'proj', 'bin', 'activate'), 'x'); w(path.join(ws, 'proj', 'lib', 'python3.12', 'site-packages', 'a.py'), 'x');
  w(path.join(ws, 'SOUL.md'), 's');
  const settings = memSettings();
  await keys.setup(PW, { settings, logN: 15 });
  const r = await createBackup({ ...inst, platform: 'linux', _holdBoxes: () => () => {}, settings, places: [places.localPlace(inst.hubHome)], hub: { version: '5.8.1' } });
  const paths = new Set(r.manifest.entries.map(e => e.path)), sk = new Set(r.manifest.skipped.map(s => s.path));
  for (const k of ['home/share/a/myproject/notes.md', 'home/share/a/myproject/conda-meta/history', 'home/share/a/owner.md', 'home/share/a/conda-meta/history',
    'workspaces/doc/conda-env/notebook.ipynb', 'workspaces/doc/proj/scripts/train.py', 'workspaces/doc/proj/pyvenv.cfg']) assert.ok(paths.has(k), `${k} kept`);
  assert.ok(sk.has('workspaces/doc/envs/clean') && !paths.has('workspaces/doc/envs/clean/conda-meta/history'), 'a clean conda env under envs/ is skipped');
  const p = await restore.prepare({ file: r.places[0].file, password: PW, ...inst, platform: 'linux', mode: 'existing' });
  apply.confirm({ ...inst, platform: 'linux', id: p.id });
  assert.strictEqual(apply.applyAtBoot({ root: inst.root }).state, 'applied');
  const rd = (f) => fs.readFileSync(f, 'utf8');
  assert.strictEqual(rd(path.join(sh, 'myproject', 'notes.md')), 'project notes');
  assert.strictEqual(rd(path.join(sh, 'owner.md')), 'top document');
  assert.strictEqual(rd(path.join(ws, 'conda-env', 'notebook.ipynb')), 'nb');
  assert.strictEqual(rd(path.join(ws, 'proj', 'scripts', 'train.py')), 'train');
});

test('a perfect venv layout named environment-model or venv-tools (a name of its own says nothing) is kept and restored whole; one marked .nobackup is skipped', async () => {
  const inst = makeInstall(TMP, 'envmodel');
  const sh = path.join(inst.hubHome, 'share', 'a'), ws = path.join(inst.root, 'workspaces', 'doc');
  venv(path.join(sh, 'environment-model'));
  w(path.join(sh, 'environment-model', 'bin', 'calibrate.py'), 'print("calibrate")\n');
  venv(path.join(sh, 'venv-tools'));
  w(path.join(sh, 'venv-tools', 'bin', 'calibrate.py'), 'print("calibrate tools")\n');
  venv(path.join(ws, 'simvenv')); w(path.join(ws, 'simvenv', '.nobackup'), ''); w(path.join(ws, 'simvenv', 'note.md'), 'mine');
  w(path.join(ws, 'SOUL.md'), 's');
  const settings = memSettings();
  await keys.setup(PW, { settings, logN: 15 });
  const r = await createBackup({ ...inst, platform: 'linux', _holdBoxes: () => () => {}, settings, places: [places.localPlace(inst.hubHome)], hub: { version: '5.8.1' } });
  const paths = new Set(r.manifest.entries.map(e => e.path)), sk = new Map(r.manifest.skipped.map(s => [s.path, s]));
  assert.ok(!sk.has('home/share/a/environment-model'), 'the name only holds env, so it is not skipped');
  assert.ok(!sk.has('home/share/a/venv-tools'), 'a name of its own may be a project that made its environment in place');
  for (const k of ['home/share/a/environment-model/pyvenv.cfg', 'home/share/a/environment-model/bin/activate', 'home/share/a/environment-model/bin/calibrate.py',
    'home/share/a/environment-model/lib/python3.12/site-packages/a.py', 'home/share/a/venv-tools/pyvenv.cfg', 'home/share/a/venv-tools/bin/activate',
    'home/share/a/venv-tools/bin/calibrate.py', 'home/share/a/venv-tools/lib/python3.12/site-packages/a.py']) assert.ok(paths.has(k), `${k} kept`);
  assert.ok(sk.get('workspaces/doc/simvenv') && sk.get('workspaces/doc/simvenv').kind === 'folder' && sk.get('workspaces/doc/simvenv').why === 'marked .nobackup', 'simvenv with an empty .nobackup is skipped');
  assert.ok(!paths.has('workspaces/doc/simvenv/note.md'), 'simvenv is not in the archive');
  const p = await restore.prepare({ file: r.places[0].file, password: PW, ...inst, platform: 'linux', mode: 'existing' });
  apply.confirm({ ...inst, platform: 'linux', id: p.id });
  assert.strictEqual(apply.applyAtBoot({ root: inst.root }).state, 'applied');
  assert.strictEqual(fs.readFileSync(path.join(sh, 'environment-model', 'bin', 'calibrate.py'), 'utf8'), 'print("calibrate")\n');
  assert.strictEqual(fs.readFileSync(path.join(sh, 'venv-tools', 'bin', 'calibrate.py'), 'utf8'), 'print("calibrate tools")\n');
});

test('measure: a folder swapped for a link after the snapshot, or with a changed identity, is not followed and is "at least"', async () => {
  const base = fs.mkdtempSync(path.join(TMP, 'swap-'));
  const a = path.join(base, 'a'), other = path.join(base, 'other'), c = path.join(base, 'c');
  w(path.join(a, 'f'), 'xxxx'); w(path.join(other, 'big'), 'y'.repeat(500)); w(path.join(c, 'f'), 'zz');
  const st = fs.lstatSync(a), stc = fs.lstatSync(c);
  const same = await skipRules.measure([{ abs: a, dev: st.dev, ino: st.ino }, { abs: c, dev: stc.dev, ino: stc.ino + 1 }]);
  assert.deepStrictEqual(same[0], { bytes: 4, files: 1, atLeast: false });
  assert.deepStrictEqual(same[1], { bytes: 0, files: 0, atLeast: true }, 'another folder now');
  fs.rmSync(a, { recursive: true }); fs.symlinkSync(other, a);
  const [r] = await skipRules.measure([{ abs: a, dev: st.dev, ino: st.ino }]);
  assert.deepStrictEqual(r, { bytes: 0, files: 0, atLeast: true });
  const [r2] = await skipRules.measure([{ abs: a }]);
  assert.deepStrictEqual(r2, { bytes: 0, files: 0, atLeast: true }, 'a link at the root is never followed, identity or not');
});

test('measure: a subfolder or a file that is gone when it is looked at again also gives "at least" (the rest is still counted)', async () => {
  const base = fs.mkdtempSync(path.join(TMP, 'gone-'));
  // fs.promises.lstat is wrapped so that a specific child always throws ENOENT, simulating a child that is gone by
  // the time measure's own lstat runs. No timing dependency: the wrapper is active for the whole measure() call.
  const goneLstat = (target) => { const real = fs.promises.lstat; let hit = false; fs.promises.lstat = function (p, ...rest) { if (String(p) === target) { hit = true; return Promise.reject(Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })); } return real.call(fs.promises, p, ...rest); }; return () => { fs.promises.lstat = real; return hit; }; };
  const mk = (n) => { const d = path.join(base, n); w(path.join(d, 'keep', 'f'), 'abc'); w(path.join(d, 'vanish', 'x'), 'gone'); w(path.join(d, 'bye.txt'), 'b'); return d; };
  const d1 = mk('d1'), d2 = mk('d2');
  const stop = goneLstat(path.join(d1, 'vanish'));
  let r1;
  try { r1 = (await skipRules.measure([{ abs: d1 }]))[0]; } finally { assert.ok(stop(), 'lstat wrapper was never called'); }
  assert.strictEqual(r1.bytes, 4); assert.strictEqual(r1.files, 2); assert.strictEqual(r1.atLeast, true, 'a child that is gone is "at least", the rest still counted');
  const [r2] = await skipRules.measure([{ abs: d2 }]);
  assert.deepStrictEqual(r2, { bytes: 8, files: 3, atLeast: false }, 'nothing removed: counted as before');
});

test('measure: an unreadable subfolder gives "at least" (the rest is still counted)', async (t) => {
  const base = fs.mkdtempSync(path.join(TMP, 'unread-'));
  const a = path.join(base, 'a');
  w(path.join(a, 'ok', 'f'), 'abc'); w(path.join(a, 'locked', 'g'), 'hidden');
  const [fine] = await skipRules.measure([{ abs: a }]);
  assert.deepStrictEqual(fine, { bytes: 9, files: 2, atLeast: false });
  if (typeof process.getuid === 'function' && process.getuid() === 0) { t.diagnostic('running as root: the unreadable-folder assertion is skipped'); return; }
  fs.chmodSync(path.join(a, 'locked'), 0);
  try {
    const [r] = await skipRules.measure([{ abs: a }]);
    assert.strictEqual(r.atLeast, true); assert.strictEqual(r.bytes, 3);
  } finally { fs.chmodSync(path.join(a, 'locked'), 0o755); }
});

test('measure: collect records dev and ino of each skipped folder', async () => {
  const { inst } = await backup('ident', fixture);
  const collect = require('../lib/backup/collect');
  const snapDir = fs.mkdtempSync(path.join(TMP, 'snap-'));
  const snap = await collect.snapshot({ root: inst.root, hubHome: inst.hubHome, home: inst.home, platform: 'linux' }, snapDir, { procOk: () => true, skipRebuildable: true });
  assert.ok(snap.skippedFolders.length >= 10);
  for (const f of snap.skippedFolders) { const st = fs.lstatSync(f.abs); assert.strictEqual(f.dev, st.dev); assert.strictEqual(f.ino, st.ino); }
});
