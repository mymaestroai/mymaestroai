'use strict';
// lib/disk-space.js: the finder and the remover of "Clear space". Temp folders only: every location is injected,
// nothing here reads or writes the real data/, ~/.claude, ~/.npm or ~/.cache.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('disk-space-iso-');
const { createDiskSpace, mangle } = require(path.join(ISO.lib, 'disk-space'));

const DAY = 86400000, HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const made = [];

function fixture(over = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'disk-space-test-'));
  made.push(root);
  const f = { root, hubHome: path.join(root, 'hub'), dataDir: path.join(root, 'data'), homeDir: path.join(root, 'home'), tmpDir: path.join(root, 'tmp') };
  f.models = path.join(f.hubHome, 'models');
  for (const d of [f.hubHome, f.dataDir, f.homeDir, f.tmpDir, f.models]) fs.mkdirSync(d, { recursive: true });
  f.make = (p, bytes = 100, ageDays = 30) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes, 1));
    old(p, ageDays);
    return p;
  };
  const old = (p, ageDays) => { const t = new Date(NOW - ageDays * DAY); fs.utimesSync(p, t, t); };
  f.age = (p, ageDays) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const n of fs.readdirSync(p)) f.age(path.join(p, n), ageDays);
    const t = new Date(NOW - ageDays * DAY);
    if (st.isSymbolicLink()) fs.lutimesSync(p, t, t); else fs.utimesSync(p, t, t);
  };
  f.ds = (extra = {}) => createDiskSpace({
    hubHome: f.hubHome, dataDir: f.dataDir, homeDir: f.homeDir, tmpDir: f.tmpDir, modelsFolder: f.models, now: () => NOW, log: () => {},
    agentsList: () => [{ name: 'helper' }], sessionIds: () => [], modelUsage: () => [], backupKeep: (n) => new Set(n), jobsList: () => [],
    ...over, ...extra,
  });
  return f;
}
const by = (scan, cat) => scan.items.filter((i) => i.category === cat);
const jobDir = (f, id) => { f.make(path.join(f.dataDir, 'jobs', id, 'out.log'), 500, 40); f.age(path.join(f.dataDir, 'jobs', id), 40); };

test.after(() => { for (const r of made) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } } });

test('every category is found, with its size, age, label and a stable 16-hex id', () => {
  const f = fixture();
  f.make(path.join(f.models, '.removed', 'old.gguf'), 1000, 3);
  f.make(path.join(f.models, 'spare.gguf'), 2000, 10);
  f.make(path.join(f.models, 'inuse.gguf'), 3000, 10);
  f.make(path.join(f.hubHome, 'backups', 'old-1.zip'), 400, 50);
  f.make(path.join(f.hubHome, 'backups', 'new-1.zip'), 400, 1);
  jobDir(f, 'job-a');
  const tmpProj = path.join(f.homeDir, '.claude', 'projects', '-tmp-anvil-space');
  f.make(path.join(tmpProj, 's.jsonl'), 700, 20); f.age(tmpProj, 20);
  const goneWs = mangle(path.join(f.hubHome, 'workspaces')) + '-gone';
  f.make(path.join(f.homeDir, '.claude', 'projects', goneWs, 's.jsonl'), 900, 20);
  f.make(path.join(f.tmpDir, 'hub-read-fetch1', 'x.pdf'), 300, 3); f.age(path.join(f.tmpDir, 'hub-read-fetch1'), 3);
  f.make(path.join(f.tmpDir, 'voice.part'), 150, 3);   // the bare *.part rule is gone: this is not proposed
  f.make(path.join(f.hubHome, 'logs', 'server.log.1'), 250, 20);
  f.make(path.join(f.homeDir, '.npm', '_cacache', 'c1'), 600, 90);
  f.make(path.join(f.homeDir, '.cache', 'pip', 'p1'), 650, 90);
  const ds = f.ds({
    modelUsage: () => [{ relPath: 'spare.gguf', used: false }, { relPath: 'inuse.gguf', used: true }],
    backupKeep: (names) => new Set(names.filter((n) => n.startsWith('new'))),
    jobsList: () => [{ id: 'job-a', status: 'finished', endedAt: new Date(NOW - 20 * DAY).toISOString() }],
  });
  const s = ds.scan();
  const one = (cat) => { const l = by(s, cat); assert.ok(l.length >= 1, `${cat} missing`); return l; };
  assert.deepStrictEqual(one('models-removed').map((i) => [path.basename(i.path), i.bytes, Math.round(i.ageDays)]), [['old.gguf', 1000, 3]]);
  assert.deepStrictEqual(one('models-unused').map((i) => [path.basename(i.path), i.bytes]), [['spare.gguf', 2000]]);
  assert.deepStrictEqual(one('backups-old').map((i) => [path.basename(i.path), i.bytes]), [['old-1.zip', 400]]);
  assert.deepStrictEqual(one('job-logs').map((i) => [path.basename(i.path), i.bytes]), [['job-a', 500]]);
  assert.deepStrictEqual(one('claude-sessions').map((i) => [path.basename(i.path), i.bytes]), [[goneWs, 900]], 'only the removed-agent folder; the -tmp- folder is never proposed');
  assert.ok(s.notSafe.some((n) => n.path === tmpProj), 'the -tmp- folder is in the not-safe list');
  assert.deepStrictEqual(one('temp').map((i) => path.basename(i.path)).sort(), ['hub-read-fetch1']);
  assert.deepStrictEqual(one('hub-logs').map((i) => [path.basename(i.path), i.bytes]), [['server.log.1', 250]]);
  assert.deepStrictEqual(one('caches').map((i) => [i.path.slice(f.homeDir.length), i.bytes]).sort(), [['/.cache/pip', 650], ['/.npm/_cacache', 600]]);
  for (const i of s.items) { assert.match(i.id, /^[0-9a-f]{16}$/); assert.ok(i.label); assert.ok(Number.isFinite(i.mtimeMs) && i.ageDays >= 0); }
  assert.strictEqual(by(s, 'temp')[0].label, 'Leftover temporary files');
  assert.strictEqual(s.totals.safeBytes, s.items.reduce((a, i) => a + i.bytes, 0));
  assert.strictEqual(s.totals.byCategory['models-removed'], 1000);
  assert.strictEqual(ds.scan().items.find((i) => i.category === 'caches').id, s.items.find((i) => i.category === 'caches').id, 'ids are stable');
});

test('young items, jobs still running or ended recently, and used model files are skipped', () => {
  const f = fixture();
  f.make(path.join(f.tmpDir, 'hub-read-young0', 'a'), 100, 0.2); f.age(path.join(f.tmpDir, 'hub-read-young0'), 0.2);
  f.make(path.join(f.tmpDir, 'unrelated-old', 'a'), 100, 90);
  f.make(path.join(f.hubHome, 'logs', 'a.log'), 100, 13);
  f.make(path.join(f.hubHome, 'logs', 'b.log'), 100, 0.5);
  f.make(path.join(f.hubHome, 'logs', 'notes.txt'), 100, 90);
  f.make(path.join(f.hubHome, '.client-staging', 'ready.json'), 10, 0.5); f.age(path.join(f.hubHome, '.client-staging'), 0.5);
  jobDir(f, 'recent'); jobDir(f, 'running'); jobDir(f, 'noend');
  f.make(path.join(f.models, 'inuse.gguf'), 10, 10);
  const s = f.ds({
    modelUsage: () => [{ relPath: 'inuse.gguf', used: true }],
    jobsList: () => [
      { id: 'recent', status: 'finished', endedAt: new Date(NOW - 2 * DAY).toISOString() },
      { id: 'running', status: 'running', endedAt: new Date(NOW - 40 * DAY).toISOString() },
      { id: 'noend', status: 'failed' },
    ],
  }).scan();
  assert.deepStrictEqual(s.items, []);
  // an old, finished one is found, and the 14-day line is the edge
  f.make(path.join(f.hubHome, 'logs', 'c.log'), 100, 15);
  f.make(path.join(f.hubHome, '.client-staging', 'old.json'), 10, 2); f.age(path.join(f.hubHome, '.client-staging'), 2);
  const s2 = f.ds().scan();
  assert.deepStrictEqual(s2.items.map((i) => path.basename(i.path)).sort(), ['.client-staging', 'c.log']);
});

test('claude sessions: folders of removed agents go, current agents and other folders stay, -tmp- folders are never proposed', () => {
  const f = fixture();
  const ws = f.hubHome + '/workspaces';
  const proj = path.join(f.homeDir, '.claude', 'projects');
  f.make(path.join(proj, mangle(path.join(ws, 'helper')), 'a.jsonl'), 10);
  f.make(path.join(proj, mangle(path.join(ws, 'gone')), 'a.jsonl'), 20);
  f.make(path.join(proj, '-home-owner-other', 'a.jsonl'), 30);
  const tmpCopy = path.join(proj, '-tmp-copy');
  f.make(path.join(tmpCopy, 'a.jsonl'), 40, 20); f.age(tmpCopy, 20);
  f.make(path.join(proj, 'loose.txt'), 5);
  const s = f.ds({ workspacesDir: ws }).scan();
  assert.deepStrictEqual(by(s, 'claude-sessions').map((i) => path.basename(i.path)), [mangle(path.join(ws, 'gone'))], 'only the removed-agent folder; the -tmp- and other folders are not proposed');
  assert.ok(s.notSafe.some((n) => n.path === tmpCopy), 'the -tmp- folder is in the not-safe list');
});

test('a symlink as the top entry is refused, in scan and in remove', () => {
  const f = fixture();
  const outside = path.join(f.root, 'outside'); f.make(path.join(outside, 'keep.txt'), 50);
  f.make(path.join(f.tmpDir, 'hub-read-real00', 'a'), 10, 5); f.age(path.join(f.tmpDir, 'hub-read-real00'), 5);
  fs.symlinkSync(outside, path.join(f.tmpDir, 'hub-read-link00'));
  const ds = f.ds();
  const s = ds.scan();
  assert.deepStrictEqual(by(s, 'temp').map((i) => path.basename(i.path)), ['hub-read-real00']);
  // a link swapped in after the scan is caught again at delete time
  const id = by(s, 'temp')[0].id;
  fs.rmSync(path.join(f.tmpDir, 'hub-read-real00'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.tmpDir, 'hub-read-real00'));
  const r = ds.remove([id], 'owner');
  assert.strictEqual(r.removed.length, 0);
  assert.strictEqual(r.failed.length, 1);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
});

test('a symlink inside a removed folder is removed as a link, its target stays intact', () => {
  const f = fixture();
  const outside = path.join(f.root, 'precious'); f.make(path.join(outside, 'data.txt'), 50);
  const dir = path.join(f.tmpDir, 'hub-read-stuff0'); f.make(path.join(dir, 'a'), 10, 5);
  fs.symlinkSync(outside, path.join(dir, 'link-to-folder'));
  fs.symlinkSync(path.join(outside, 'data.txt'), path.join(dir, 'link-to-file'));
  f.age(dir, 5);
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.strictEqual(r.removed.length, 1);
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(fs.readFileSync(path.join(outside, 'data.txt')).length, 50);
});

test('workspaces, share, conversations, medical, legal, users are never proposed, even placed in a category root by a link', () => {
  const f = fixture();
  const targets = {
    workspaces: path.join(f.hubHome, 'workspaces', 'helper'),
    share: path.join(f.hubHome, 'share', 'common'),
    conversations: path.join(f.dataDir, 'conversations'),
    medical: path.join(f.hubHome, 'medical'),
    legal: path.join(f.hubHome, 'legal'),
    users: path.join(f.hubHome, 'users'),
  };
  for (const t of Object.values(targets)) f.make(path.join(t, 'f.txt'), 10, 90);
  f.age(path.join(f.hubHome, 'workspaces'), 90); f.age(path.join(f.hubHome, 'share'), 90);
  let i = 0;
  fs.mkdirSync(path.join(f.models, '.removed'), { recursive: true });
  for (const t of Object.values(targets)) {
    fs.symlinkSync(t, path.join(f.tmpDir, `hub-read-lnk${i}00`));
    fs.symlinkSync(t, path.join(f.models, '.removed', `l${i}`));
    i++;
  }
  fs.mkdirSync(path.join(f.homeDir, '.claude', 'projects'), { recursive: true });
  fs.symlinkSync(targets.workspaces, path.join(f.homeDir, '.claude', 'projects', '-tmp-x'));
  // a real folder named for a protected area, inside a category root, is refused too (model files under share/ and legal/)
  fs.mkdirSync(path.join(f.hubHome, 'logs'), { recursive: true });
  const ds = f.ds({ modelUsage: () => [{ relPath: 'share/x.gguf', used: false }, { relPath: 'legal/y.gguf', used: false }] });
  f.make(path.join(f.models, 'share', 'x.gguf'), 10, 90);
  f.make(path.join(f.models, 'legal', 'y.gguf'), 10, 90);
  const s = ds.scan();
  assert.deepStrictEqual(s.items, []);
  // even asking for ids that would have been made from those paths does nothing
  const { createHash } = require('crypto');
  const guess = createHash('sha256').update(`temp\0${fs.realpathSync(f.tmpDir)}\0hub-read-lnk000\0${fs.lstatSync(path.join(f.tmpDir, 'hub-read-lnk000')).dev}:${fs.lstatSync(path.join(f.tmpDir, 'hub-read-lnk000')).ino}`).digest('hex').slice(0, 16);
  const r = ds.remove([guess], 'owner');
  assert.strictEqual(r.removed.length, 0);
  for (const t of Object.values(targets)) assert.ok(fs.existsSync(path.join(t, 'f.txt')));
  assert.deepStrictEqual(ds.emptyRemoved('owner').removed, []);
  for (const t of Object.values(targets)) assert.ok(fs.existsSync(path.join(t, 'f.txt')));
});

test('the data folder is never proposed, except the job folders of finished jobs', () => {
  const f = fixture();
  f.make(path.join(f.dataDir, 'jobs', 'keepme', 'out.log'), 10, 90);
  f.make(path.join(f.dataDir, 'jobs', 'gone', 'out.log'), 10, 90); f.age(path.join(f.dataDir, 'jobs', 'gone'), 90);
  f.make(path.join(f.dataDir, 'memory.db'), 10, 90);
  const s = f.ds({ jobsList: () => [
    { id: 'gone', status: 'lost', endedAt: new Date(NOW - 90 * DAY).toISOString() },
    { id: '..', status: 'lost', endedAt: new Date(NOW - 90 * DAY).toISOString() },
    { id: 'a/b', status: 'lost', endedAt: new Date(NOW - 90 * DAY).toISOString() },
  ] }).scan();
  assert.deepStrictEqual(s.items.map((i) => i.path), [path.join(f.dataDir, 'jobs', 'gone')]);
  // the models folder placed inside the data folder: nothing from it
  const g = fixture();
  const inData = path.join(g.dataDir, 'models');
  fs.mkdirSync(inData, { recursive: true });
  g.make(path.join(inData, '.removed', 'x'), 10, 90);
  assert.deepStrictEqual(g.ds({ modelsFolder: inData }).scan().items, []);
});

test('remove with an unknown id, a path, or nothing', () => {
  const f = fixture();
  const keep = f.make(path.join(f.tmpDir, 'hub-read-keep00', 'a'), 10, 0.1);
  const ds = f.ds();
  const r = ds.remove(['deadbeefdeadbeef', keep, path.join(f.tmpDir, 'hub-read-keep00')], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0);
  assert.deepStrictEqual(r.failed.map((x) => [x.ok, x.why]), [[false, 'gone or no longer safe'], [false, 'gone or no longer safe'], [false, 'gone or no longer safe']]);
  assert.ok(fs.existsSync(keep));
  assert.deepStrictEqual(ds.remove(undefined, 'owner'), { removed: [], failed: [], freedBytes: 0 });
});

test('remove deletes by id and logs one jsonl line per item (mode 0600)', () => {
  const f = fixture();
  f.make(path.join(f.tmpDir, 'hub-read-a00000', 'x'), 100, 5); f.age(path.join(f.tmpDir, 'hub-read-a00000'), 5);
  f.make(path.join(f.tmpDir, 'hub-read-b00000', 'x'), 200, 5); f.age(path.join(f.tmpDir, 'hub-read-b00000'), 5);
  f.make(path.join(f.tmpDir, 'hub-read-c00000', 'x'), 300, 5); f.age(path.join(f.tmpDir, 'hub-read-c00000'), 5);
  const ds = f.ds();
  const s = ds.scan();
  const ids = s.items.filter((i) => /hub-read-(a00000|b00000)$/.test(i.path)).map((i) => i.id);
  const r = ds.remove([...ids, 'ffffffffffffffff'], 'sam');
  assert.strictEqual(r.removed.length, 2);
  assert.strictEqual(r.freedBytes, 300);
  assert.strictEqual(r.failed.length, 1);
  assert.ok(!fs.existsSync(path.join(f.tmpDir, 'hub-read-a00000')) && !fs.existsSync(path.join(f.tmpDir, 'hub-read-b00000')));
  assert.ok(fs.existsSync(path.join(f.tmpDir, 'hub-read-c00000')));
  assert.strictEqual(ds.removalLogPath, path.join(f.dataDir, 'disk-space-removals.jsonl'));
  const lines = fs.readFileSync(ds.removalLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // two records per item: the intent first (phase start), then the outcome (phase done)
  assert.strictEqual(lines.length, 4);
  assert.deepStrictEqual(lines.map((l) => l.phase), ['start', 'done', 'start', 'done']);
  for (const l of lines) { assert.strictEqual(l.by, 'sam'); assert.strictEqual(l.category, 'temp'); assert.ok(Date.parse(l.at)); assert.ok(l.path); }
  for (const l of lines.filter((x) => x.phase === 'done')) assert.strictEqual(l.ok, true);
  for (const l of lines.filter((x) => x.phase === 'start')) assert.ok(!('ok' in l));
  assert.deepStrictEqual(lines.filter((l) => l.phase === 'done').map((l) => l.bytes).sort(), [100, 200]);
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir).filter((n) => n.startsWith('.mm-clear-')), [], 'the holding folder is gone after success');
  assert.strictEqual(fs.statSync(ds.removalLogPath).mode & 0o777, 0o600);
  // a second remove of the same ids: gone
  assert.strictEqual(ds.remove(ids, 'sam').removed.length, 0);
});

test('emptyRemoved removes every entry under models/.removed and nothing else', () => {
  const f = fixture();
  f.make(path.join(f.models, '.removed', 'a.gguf'), 100, 2);
  f.make(path.join(f.models, '.removed', 'manifest.json'), 10, 2);
  const keepModel = f.make(path.join(f.models, 'keep.gguf'), 100, 90);
  const keepTmp = f.make(path.join(f.tmpDir, 'hub-read-old000', 'a'), 10, 5); f.age(path.join(f.tmpDir, 'hub-read-old000'), 5);
  const outside = f.make(path.join(f.root, 'outside', 'o.gguf'), 10);
  fs.symlinkSync(outside, path.join(f.models, '.removed', 'link.gguf'));
  const ds = f.ds({ modelUsage: () => [{ relPath: 'keep.gguf', used: false }] });
  const r = ds.emptyRemoved('owner');
  assert.strictEqual(r.removed.length, 2);
  assert.strictEqual(r.freedBytes, 110);
  assert.deepStrictEqual(fs.readdirSync(path.join(f.models, '.removed')), ['link.gguf']);   // a link is refused, not followed
  assert.ok(fs.existsSync(outside) && fs.existsSync(keepModel) && fs.existsSync(keepTmp));
  const lines = fs.readFileSync(ds.removalLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.category === 'models-removed'));
});

test('emptyRemoved does nothing when .removed itself is a link', () => {
  const f = fixture();
  const elsewhere = path.join(f.root, 'elsewhere'); f.make(path.join(elsewhere, 'a'), 10);
  fs.symlinkSync(elsewhere, path.join(f.models, '.removed'));
  const r = f.ds().emptyRemoved('owner');
  assert.deepStrictEqual(r.removed, []);
  assert.ok(fs.existsSync(path.join(elsewhere, 'a')));
});

test('notSafe lists the 10 largest uncategorised folders, without ids', () => {
  const f = fixture();
  for (let i = 1; i <= 12; i++) f.make(path.join(f.hubHome, `big${i}`, 'f'), i * 1000);
  f.make(path.join(f.hubHome, 'workspaces', 'helper', 'deep', 'f'), 50000);
  f.make(path.join(f.dataDir, 'dbs', 'f'), 30000);
  f.make(path.join(f.homeDir, 'Documents', 'f'), 20000);
  f.make(path.join(f.hubHome, 'backups', 'k.zip'), 99999, 1);   // a category root: covered, not listed
  f.make(path.join(f.tmpDir, 'hub-read-old000', 'a'), 77777, 5); f.age(path.join(f.tmpDir, 'hub-read-old000'), 5);
  const s = f.ds().scan();
  assert.strictEqual(s.notSafe.length, 10);
  assert.ok(s.notSafe.every((n) => typeof n.path === 'string' && Number.isFinite(n.bytes) && n.id === undefined));
  assert.deepStrictEqual(s.notSafe.map((n) => n.bytes), [...s.notSafe.map((n) => n.bytes)].sort((a, b) => b - a));
  assert.strictEqual(s.notSafe[0].path, path.join(f.hubHome, 'workspaces'));
  assert.ok(s.notSafe.some((n) => n.path === path.join(f.dataDir, 'dbs')));
  assert.ok(s.notSafe.some((n) => n.path === path.join(f.homeDir, 'Documents')));
  assert.ok(!s.notSafe.some((n) => n.path === path.join(f.hubHome, 'backups')));
  assert.ok(!s.notSafe.some((n) => n.path.startsWith(path.join(f.tmpDir))));
});

test('sizes do not follow links, and a capped walk says approx', () => {
  const f = fixture();
  const outside = path.join(f.root, 'huge'); f.make(path.join(outside, 'big'), 100000);
  const dir = path.join(f.tmpDir, 'hub-read-sz0000'); f.make(path.join(dir, 'a'), 10, 5);
  fs.symlinkSync(outside, path.join(dir, 'l'));
  f.age(dir, 5);
  const it = f.ds().scan().items[0];
  assert.ok(it.bytes < 1000, `counted ${it.bytes}`);
  assert.ok(!it.approx);
  // a capped walk proposes nothing, whatever the category (an age rule or not)
  for (let i = 0; i < 30; i++) { f.make(path.join(dir, `n${i}`), 1, 5); f.make(path.join(f.homeDir, '.npm', '_cacache', `n${i}`), 1, 5); }
  f.age(dir, 5);
  const capped = f.ds().scan({ maxEntries: 5 });
  assert.deepStrictEqual(by(capped, 'temp'), []);
  assert.deepStrictEqual(by(capped, 'caches'), []);
  assert.strictEqual(capped.approx, true);
});

test('claude sessions fail closed: no agent list (throws or empty) proposes no removed-agent folder; the -tmp- folder is never proposed', () => {
  const f = fixture();
  const ws = '/srv/maestro/workspaces';
  const proj = path.join(f.homeDir, '.claude', 'projects');
  f.make(path.join(proj, mangle(path.join(ws, 'gone')), 'a.jsonl'), 20);
  f.make(path.join(proj, mangle(path.join(ws, 'helper')), 'a.jsonl'), 10);
  const tmpCopy = path.join(proj, '-tmp-copy');
  f.make(path.join(tmpCopy, 'a.jsonl'), 40, 20); f.age(tmpCopy, 20);
  const names = (s) => by(s, 'claude-sessions').map((i) => path.basename(i.path));
  assert.deepStrictEqual(names(f.ds({ workspacesDir: ws, agentsList: () => [] }).scan()), [], 'empty list');
  assert.deepStrictEqual(names(f.ds({ workspacesDir: ws, agentsList: () => { throw new Error('agents file unreadable'); } }).scan()), [], 'throws');
  const ok = f.ds({ workspacesDir: ws, agentsList: () => [{ name: 'helper' }] });
  assert.deepStrictEqual(names(ok.scan()), [mangle(path.join(ws, 'gone'))], 'a real list still works');
  assert.ok(ok.scan().notSafe.some((n) => n.path === tmpCopy), 'the -tmp- folder is in the not-safe list');
  // remove() works from the same candidates: nothing of a removed agent is deleted on a failed list
  const bad = f.ds({ workspacesDir: ws, agentsList: () => { throw new Error('x'); } });
  const id = ok.scan().items.find((i) => path.basename(i.path) === mangle(path.join(ws, 'gone'))).id;
  const r = bad.remove([id], 'tester');
  assert.strictEqual(r.removed.length, 0);
  assert.ok(fs.existsSync(path.join(proj, mangle(path.join(ws, 'gone')))));
});

// ── review round 1 ────────────────────────────────────────────────────────────────────────────────────
const oldDir = (f, p, bytes = 100, days = 5) => { f.make(path.join(p, 'a'), bytes, days); f.age(p, days); return p; };
const doneLines = (ds) => fs.readFileSync(ds.removalLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('ids: the same log name in hubHome root and hubHome/logs gives two ids; scan never repeats an id', () => {
  const f = fixture();
  f.make(path.join(f.hubHome, 'logs', 'server.log'), 10, 20);
  f.make(path.join(f.hubHome, 'server.log'), 10, 20);
  const s = f.ds().scan();
  const logs = by(s, 'hub-logs');
  assert.strictEqual(logs.length, 2);
  assert.notStrictEqual(logs[0].id, logs[1].id);
  assert.strictEqual(new Set(s.items.map((i) => i.id)).size, s.items.length);
  // a duplicate relPath from the model listing does not make two items either
  f.make(path.join(f.models, 'm.gguf'), 10, 20);
  const s2 = f.ds({ modelUsage: () => [{ relPath: 'm.gguf', used: false }, { relPath: 'm.gguf', used: false }] }).scan();
  assert.strictEqual(by(s2, 'models-unused').length, 1);
});

test('ids: a different file placed at the same path later has a different id, so the old confirmation fails', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-swap00'));
  const ds = f.ds();
  const id = by(ds.scan(), 'temp')[0].id;
  oldDir(f, path.join(f.root, 'new-one'), 100);      // made while the old one still exists, so it cannot reuse its inode
  fs.rmSync(dir, { recursive: true });
  fs.renameSync(path.join(f.root, 'new-one'), dir);   // same path and name, a different folder
  const again = by(ds.scan(), 'temp')[0];
  assert.notStrictEqual(again.id, id);
  const r = ds.remove([id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'gone or no longer safe');
  assert.ok(fs.existsSync(dir), 'the new folder is untouched');
});

test('remove refuses a list with duplicate ids, all of it', () => {
  const f = fixture();
  const a = oldDir(f, path.join(f.tmpDir, 'hub-read-a00000')), b = oldDir(f, path.join(f.tmpDir, 'hub-read-b00000'));
  const ds = f.ds();
  const items = ds.scan().items;
  const ida = items.find((i) => i.path === a).id, idb = items.find((i) => i.path === b).id;
  const r = ds.remove([ida, idb, ida], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0);
  assert.strictEqual(r.failed[0].why, 'duplicate ids');
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test('claude -tmp- folders are never proposed (old, young, source alive or not) and are in the not-safe list when big enough to rank', () => {
  const f = fixture();
  const proj = path.join(f.homeDir, '.claude', 'projects');
  const mk = (name, bytes, days) => { f.make(path.join(proj, name, 's.jsonl'), bytes, days); f.age(path.join(proj, name), days); };
  // folder names are the mangled path of the source, as the Claude client builds them
  const alive = mangle(path.join(f.tmpDir, 'copy-alive')), gone = mangle(path.join(f.tmpDir, 'copy-gone')), young = mangle(path.join(f.tmpDir, 'copy-young'));
  mk(alive, 10, 30); mk(alive + '-sub', 10, 30); mk(gone, 10, 30); mk(young, 10, 2);
  fs.mkdirSync(path.join(f.tmpDir, 'copy-alive'));
  fs.mkdirSync(path.join(f.tmpDir, 'copy-young'));
  const big = path.join(proj, '-tmp-big');
  f.make(path.join(big, 's.jsonl'), 20000, 30); f.age(big, 30);
  const s = f.ds().scan();
  assert.deepStrictEqual(by(s, 'claude-sessions'), [], 'no -tmp- folder is proposed');
  assert.ok(s.notSafe.some((n) => n.path === big), 'the big -tmp- folder ranks in the not-safe list');
});

test('temp and logs: a capped walk is not proposed (age rules need the whole folder); a bare *.part is never proposed', () => {
  const f = fixture();
  const dir = path.join(f.tmpDir, 'hub-read-big000');
  for (let i = 0; i < 10; i++) f.make(path.join(dir, `n${i}`), 1, 5);
  f.age(dir, 5);
  f.make(path.join(f.tmpDir, 'download.part'), 10, 90);
  f.make(path.join(f.hubHome, 'logs', 'a.log'), 10, 20);
  assert.deepStrictEqual(f.ds().scan().items.map((i) => path.basename(i.path)).sort(), ['a.log', 'hub-read-big000']);
  const capped = f.ds().scan({ maxEntries: 3 });
  assert.deepStrictEqual(capped.items.filter((i) => i.category === 'temp'), []);
  assert.strictEqual(capped.approx, true);
  assert.strictEqual(f.ds().scan({ maxEntries: 5 }).items.filter((i) => i.category === 'temp').length, 0);
});

test('safe delete: a nested link inside a removed folder is unlinked, its target stays, the holding folder is gone', () => {
  const f = fixture();
  const outside = path.join(f.root, 'precious'); f.make(path.join(outside, 'data.txt'), 50);
  const dir = path.join(f.tmpDir, 'hub-read-nest00');
  f.make(path.join(dir, 'sub', 'deeper', 'a'), 10, 5);
  fs.symlinkSync(outside, path.join(dir, 'sub', 'link-to-folder'));
  fs.symlinkSync(path.join(outside, 'data.txt'), path.join(dir, 'sub', 'deeper', 'link-to-file'));
  f.age(dir, 5);
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.strictEqual(r.removed.length, 1);
  assert.strictEqual(r.freedBytes, it.bytes);
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(fs.readFileSync(path.join(outside, 'data.txt')).length, 50);
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), []);
});

test('safe delete: an item owned by another uid is refused (injected uid), nothing removed, and the refusal is logged', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-theirs'));
  const mine = typeof process.getuid === 'function' ? process.getuid() : 0;
  const ds = f.ds({ uid: () => mine + 1 });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0);
  assert.strictEqual(r.failed[0].why, 'not owned by this user');
  assert.ok(fs.existsSync(dir));
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), ['hub-read-theirs'], 'no holding folder left');
  const l = doneLines(ds);
  assert.strictEqual(l[l.length - 1].ok, false);
  // the real uid works
  assert.strictEqual(f.ds({ uid: () => mine }).remove([it.id], 'owner').removed.length, 1);
});

test('safe delete: an item replaced between scan and remove is not deleted (the new file stays)', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-race00'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, 'a new file');          // same path, now a different thing
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'gone or no longer safe');
  assert.strictEqual(fs.readFileSync(dir, 'utf8'), 'a new file');
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), ['hub-read-race00']);
});

test('safe delete: a swap right after validation (during the move) stays in holding and is reported "changed while removing"', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-late00'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  // swap the path after the id was resolved and the first check passed: hook the first rename
  const realRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = function (a, b) {
    if (!swapped && a === dir) { swapped = true; fs.writeFileSync(path.join(f.root, 'imp'), 'impostor'); realRename.call(fs, dir, path.join(f.root, 'orig')); realRename.call(fs, path.join(f.root, 'imp'), dir); }
    return realRename.call(fs, a, b);
  };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.renameSync = realRename; }
  assert.ok(swapped);
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed while removing');
  assert.ok(!fs.existsSync(dir), 'never renamed back');
  const h = r.failed[0].holding;
  assert.ok(h && fs.readFileSync(path.join(h, 'x'), 'utf8') === 'impostor', 'the impostor stays in holding');
});

test('safe delete: an error leaves what remains in the holding folder and reports its path', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-stuck0'));
  f.make(path.join(dir, 'sub', 'b'), 10, 5); f.age(dir, 5);
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const realUnlink = fs.unlinkSync;
  fs.unlinkSync = function (p) { if (String(p).startsWith('/proc/self/fd/') && fs.lstatSync(p).size === 10) throw new Error('EPERM: pretend'); return realUnlink.call(fs, p); };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.unlinkSync = realUnlink; }
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0, 'bytes count only when fully gone');
  assert.match(r.failed[0].why, /pretend/);
  const holding = r.failed[0].holding;
  assert.ok(holding && path.dirname(holding) === f.tmpDir && path.basename(holding).startsWith('.mm-clear-'));
  assert.ok(fs.readdirSync(path.join(holding, 'staged')).some((n) => fs.statSync(path.join(holding, 'staged', n)).size === 10), 'the file stays staged in holding');
  assert.strictEqual(fs.statSync(holding).mode & 0o777, 0o700);
  const l = doneLines(ds);
  assert.strictEqual(l[l.length - 1].ok, false);
  assert.strictEqual(l[l.length - 1].holding, holding);
});

test('log: an intent record before the removal, an outcome after; an unwritable log still removes and says logError', () => {
  const f = fixture();
  const a = oldDir(f, path.join(f.tmpDir, 'hub-read-l10000'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  let seenStart = null;
  const realRename = fs.renameSync;
  fs.renameSync = function (x, y) { if (x === a) seenStart = fs.readFileSync(ds.removalLogPath, 'utf8'); return realRename.call(fs, x, y); };
  try { ds.remove([it.id], 'sam'); } finally { fs.renameSync = realRename; }
  assert.ok(seenStart && JSON.parse(seenStart.trim()).phase === 'start', 'the start record is on disk before the delete');
  const l = doneLines(ds);
  assert.deepStrictEqual(l.map((x) => x.phase), ['start', 'done']);
  assert.strictEqual(l[1].ok, true);
  // the log cannot be written: a file stands where the data folder should be
  const g = fixture();
  oldDir(g, path.join(g.tmpDir, 'hub-read-l20000'));
  fs.rmSync(g.dataDir, { recursive: true });
  fs.writeFileSync(g.dataDir, 'not a folder');
  const ds2 = g.ds();
  const id2 = by(ds2.scan(), 'temp')[0].id;
  const r = ds2.remove([id2], 'sam');
  assert.strictEqual(r.removed.length, 1);
  assert.strictEqual(r.logError, 'the removal log could not be written');
  assert.ok(!fs.existsSync(path.join(g.tmpDir, 'hub-read-l20000')));
});

// ── review round 2 ────────────────────────────────────────────────────────────────────────────────────
test('mounts: a mount point inside the item (or equal to it) refuses it and deletes nothing; one outside lets it go; \\040 is decoded', () => {
  const f = fixture();
  const line = (mp) => `36 25 98:0 / ${mp} rw,relatime shared:1 - ext4 /dev/sda1 rw`;
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-mnt001'));
  const id = (ds) => by(ds.scan(), 'temp').find((i) => i.path === dir).id;
  const inside = f.ds({ mountInfo: () => line(`${dir}/a`) });
  const r1 = inside.remove([id(inside)], 'owner');
  assert.deepStrictEqual(r1.removed, []);
  assert.strictEqual(r1.failed[0].why, 'a mounted folder is inside');
  assert.ok(fs.existsSync(path.join(dir, 'a')));
  const equal = f.ds({ mountInfo: () => line(dir) });
  assert.strictEqual(equal.remove([id(equal)], 'owner').failed[0].why, 'a mounted folder is inside');
  assert.ok(fs.existsSync(dir));
  // a sibling whose name only starts with the same text, and an unrelated mount, do not count
  const outside = f.ds({ mountInfo: () => [line('/'), line(`${dir}x`), line(path.join(f.root, 'elsewhere'))].join('\n') });
  assert.strictEqual(outside.remove([id(outside)], 'owner').removed.length, 1);
  assert.ok(!fs.existsSync(dir));
  // octal escapes: a folder with a space in its name
  const g = fixture();
  const sp = path.join(g.models, 'a b'); g.make(path.join(sp, 'x.gguf'), 10, 20);
  const esc = (p) => p.replace(/ /g, '\\040');
  const ds = g.ds({ modelUsage: () => [{ relPath: 'a b', used: false }], mountInfo: () => line(esc(path.join(sp, 'mnt'))) });
  const it = by(ds.scan(), 'models-unused')[0];
  assert.strictEqual(ds.remove([it.id], 'owner').failed[0].why, 'a mounted folder is inside');
  assert.ok(fs.existsSync(path.join(sp, 'x.gguf')));
  // unreadable mountinfo: a folder item is refused, a file item still goes
  const h = f.ds({ mountInfo: () => { throw new Error('no /proc'); } });
  const d2 = oldDir(f, path.join(f.tmpDir, 'hub-read-mnt002'));
  const lg = f.make(path.join(f.hubHome, 'logs', 'old.log'), 10, 20);
  const sc = h.scan();
  const r2 = h.remove([by(sc, 'temp')[0].id, by(sc, 'hub-logs')[0].id], 'owner');
  assert.strictEqual(r2.failed[0].why, 'mounted folders could not be checked');
  assert.deepStrictEqual(r2.removed.map((x) => x.category), ['hub-logs']);
  assert.ok(fs.existsSync(path.join(d2, 'a')));
  assert.ok(!fs.existsSync(lg));
});

// ── review round 3 ────────────────────────────────────────────────────────────────────────────────────
test('snapshot: an old backup whose manifest is rewritten to the same size after the scan fails (new mtime, new file; identical size and mtime cannot be seen by any stat snapshot), nothing deleted', () => {
  for (const variant of ['new-mtime', 'new-file']) {
    const f = fixture();
    const dir = path.join(f.hubHome, 'backups', 'b1');
    f.make(path.join(dir, 'manifest.json'), 50, 20); f.make(path.join(dir, 'sub', 'data'), 30, 20); f.age(dir, 20);
    const ds = f.ds({ backupKeep: () => new Set(['keep']) });
    const it = by(ds.scan(), 'backups-old')[0];
    assert.ok(it, variant);
    const mf = path.join(dir, 'manifest.json');
    if (variant === 'new-file') { fs.writeFileSync(path.join(dir, 'extra'), 'x'); }
    else {
      fs.writeFileSync(mf, Buffer.alloc(50, 9));                       // same length
      const t = new Date(NOW - 3 * DAY); fs.utimesSync(mf, t, t);
    }
    const r = ds.remove([it.id], 'owner');
    assert.deepStrictEqual(r.removed, [], variant);
    assert.ok(r.failed.length === 1, variant);
    assert.ok(fs.existsSync(mf) && fs.existsSync(path.join(dir, 'sub', 'data')), variant);
  }
});

test('snapshot: a change made after the move (before the wipe) stays in holding and is reported "changed since you confirmed it"', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-snap00'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const realRename = fs.renameSync;
  fs.renameSync = function (a, b) { const r = realRename.call(fs, a, b); if (a === dir) fs.writeFileSync(path.join(b, 'late'), 'new'); return r; };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.renameSync = realRename; }
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed since you confirmed it');
  assert.ok(!fs.existsSync(dir), 'never renamed back');
  const h = r.failed[0].holding;
  assert.ok(h && fs.existsSync(path.join(h, 'x', 'late')) && fs.existsSync(path.join(h, 'x', 'a')), 'all of it stays in holding');
});

test('wipe: a file added into a confirmed folder after the move-time check is not deleted; the item fails with its holding path', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-wipe00'));
  f.make(path.join(dir, 'sub', 'b'), 10, 5); f.age(dir, 5);
  let hooked = null;
  const ds = f.ds({ beforeWipe: (moved) => { hooked = moved; fs.writeFileSync(path.join(moved, 'sub', 'late'), 'new'); fs.writeFileSync(path.join(moved, 'late2'), 'new'); } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.ok(hooked);
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed since you confirmed it');
  const h = r.failed[0].holding;
  assert.ok(h && path.dirname(hooked) === h);
  const rec = JSON.parse(fs.readFileSync(path.join(h, 'recovery.json'), 'utf8'));
  const subEntry = rec.entries.find((e) => e.was === 'sub');
  assert.ok(subEntry, 'the folder is kept in staged and listed');
  assert.strictEqual(fs.readFileSync(path.join(h, subEntry.staged, 'late'), 'utf8'), 'new');
  assert.strictEqual(fs.readFileSync(path.join(h, 'x', 'late2'), 'utf8'), 'new');
  assert.ok(!fs.existsSync(path.join(h, 'x', 'a')) && !fs.existsSync(path.join(h, subEntry.staged, 'b')), 'confirmed entries were deleted');
  assert.ok(!fs.existsSync(dir), 'never renamed back');
});

test('wipe: a confirmed file replaced in the window (same name, new content) is not deleted', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-wipe01'));
  const ds = f.ds({ beforeWipe: (moved) => { fs.writeFileSync(path.join(moved, 'a'), 'grown content'); } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed since you confirmed it');
  assert.strictEqual(fs.readFileSync(path.join(r.failed[0].holding, 'x', 'a'), 'utf8'), 'grown content');
});

test('single file: a log appended to after the scan (same inode, new size) is not deleted and stays in holding', () => {
  const f = fixture();
  const log = f.make(path.join(f.hubHome, 'logs', 'old.log'), 100, 30);
  const ds = f.ds();
  const it = by(ds.scan(), 'hub-logs')[0];
  assert.ok(it);
  const ino = fs.statSync(log).ino;
  // appended right after the final check, just before the move (the id would otherwise already fail): same inode, new size, same mtime
  const realRename = fs.renameSync;
  fs.renameSync = function (x, y) { if (x === log) { fs.appendFileSync(log, 'more'); const t = new Date(NOW - 30 * DAY); fs.utimesSync(log, t, t); } return realRename.call(fs, x, y); };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.renameSync = realRename; }
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed.length, 1);
  assert.ok(!fs.existsSync(log), 'never renamed back');
  const h = r.failed[0].holding;
  assert.ok(h);
  const st = fs.statSync(path.join(h, 'x'));
  assert.strictEqual(st.ino, ino);
  assert.strictEqual(st.size, 104);
});

test('single file: a log changed in the window after the move (new size) is not deleted', () => {
  const f = fixture();
  const log = f.make(path.join(f.hubHome, 'logs', 'old2.log'), 100, 30);
  const ds = f.ds();
  const it = by(ds.scan(), 'hub-logs')[0];
  assert.ok(it);
  const realRename = fs.renameSync;
  fs.renameSync = function (a, b) { const r = realRename.call(fs, a, b); if (a === log) { fs.appendFileSync(b, 'x'); const t = new Date(NOW - 30 * DAY); fs.utimesSync(b, t, t); } return r; };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.renameSync = realRename; }
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed since you confirmed it');
  assert.strictEqual(fs.statSync(path.join(r.failed[0].holding, 'x')).size, 101);
});

test('snapshot: a post-move snapshot over a small injected limit is refused and stays in holding', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-big000'));
  for (const n of ['b', 'c', 'd']) f.make(path.join(dir, n), 10, 5);
  f.age(dir, 5);
  const ds = f.ds({ snapMaxEntries: 2 });
  const it = by(ds.scan(), 'temp')[0];
  assert.ok(it);
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'too large to check again');
  assert.ok(!fs.existsSync(dir), 'never renamed back');
  assert.ok(fs.existsSync(path.join(r.failed[0].holding, 'x', 'a')), 'nothing deleted');
});

test('descriptor delete: a normal tree is removed, a link inside is unlinked and its target stays', () => {
  const f = fixture();
  const outside = path.join(f.root, 'precious'); f.make(path.join(outside, 'data.txt'), 50);
  const dir = path.join(f.tmpDir, 'hub-read-fd0000');
  f.make(path.join(dir, 'a', 'b', 'c'), 10, 5); f.make(path.join(dir, 'top'), 5, 5);
  fs.symlinkSync(outside, path.join(dir, 'a', 'lnk'));
  f.age(dir, 5);
  const ds = f.ds({ procFd: true });
  const r = ds.remove([by(ds.scan(), 'temp')[0].id], 'owner');
  assert.strictEqual(r.removed.length, 1);
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(fs.readFileSync(path.join(outside, 'data.txt')).length, 50);
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), []);
});

test('descriptor delete: where /proc/self/fd is not usable a folder item is refused and a file item is removed', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-nofd00'));
  const lg = f.make(path.join(f.hubHome, 'logs', 'old.log'), 10, 20);
  const ds = f.ds({ procFd: false });
  const sc = ds.scan();
  const r = ds.remove([by(sc, 'temp')[0].id, by(sc, 'hub-logs')[0].id], 'owner');
  assert.strictEqual(r.failed[0].why, 'folders can only be cleared on Linux');
  assert.deepStrictEqual(r.removed.map((x) => x.category), ['hub-logs']);
  assert.ok(fs.existsSync(path.join(dir, 'a')));
  assert.ok(!fs.existsSync(lg));
});

test('ids bind size and newest change: a file rewritten in place after the preview fails its old id and stays intact', () => {
  const f = fixture();
  const file = f.make(path.join(f.hubHome, 'logs', 'server.log'), 100, 20);
  const ds = f.ds();
  const it = by(ds.scan(), 'hub-logs')[0];
  const ino = fs.statSync(file).ino;
  fs.writeFileSync(file, Buffer.alloc(150, 2));      // same inode, bigger, older mtime kept: size alone changes the id
  old(file, 20);
  assert.strictEqual(fs.statSync(file).ino, ino);
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'gone or no longer safe');
  assert.strictEqual(fs.statSync(file).size, 150);
  // same size, new mtime
  const it2 = by(ds.scan(), 'hub-logs')[0];
  fs.writeFileSync(file, Buffer.alloc(150, 3)); old(file, 19);
  assert.strictEqual(ds.remove([it2.id], 'owner').removed.length, 0);
  assert.ok(fs.existsSync(file));
  function old(p, d) { const t = new Date(NOW - d * DAY); fs.utimesSync(p, t, t); }
});

test('claude -tmp- folders: a -tmp- folder named after anything (a temp-folder source or a made-up source) is never proposed; the category label names removed agents only', () => {
  const f = fixture();
  const proj = path.join(f.homeDir, '.claude', 'projects');
  // folder names are the mangled path of the source, as the Claude client builds them: one that still exists in the temp folder, one that does not
  const alive = mangle(path.join(f.tmpDir, 'copy-alive')), gone = mangle(path.join(f.tmpDir, 'copy-gone'));
  fs.mkdirSync(path.join(f.tmpDir, 'copy-alive'));
  for (const n of [alive, gone]) { f.make(path.join(proj, n, 's.jsonl'), 10, 30); f.age(path.join(proj, n), 30); }
  const ws = '/srv/maestro/workspaces';
  f.make(path.join(proj, mangle(path.join(ws, 'gone')), 'a.jsonl'), 20);
  const s = f.ds({ workspacesDir: ws }).scan();
  assert.deepStrictEqual(by(s, 'claude-sessions').map((i) => path.basename(i.path)), [mangle(path.join(ws, 'gone'))], 'only the removed-agent folder; no -tmp- folder is proposed');
  assert.ok(s.notSafe.some((n) => n.path === path.join(proj, alive)) && s.notSafe.some((n) => n.path === path.join(proj, gone)), 'both -tmp- folders take part in the not-safe list');
  assert.strictEqual(s.categories.find((c) => c.category === 'claude-sessions').label, 'Claude session files of removed agents');
});

test('temp: only the exact folder names this program makes; hub-migration is not proposed, a real prefix + 6 characters is (when old)', () => {
  const f = fixture();
  for (const n of ['hub-migration', 'hub-read-abc', 'hub-read-abcdefg', 'maestro-link-', 'maestro-link-x', 'hub-', 'hub-read-abc12!']) oldDir(f, path.join(f.tmpDir, n));
  for (const n of ['hub-read-aB3dE9', 'maestro-link-cwd-Zz9Y8x', 'maestro-link-codex-123456']) oldDir(f, path.join(f.tmpDir, n));
  oldDir(f, path.join(f.tmpDir, 'mm-localimg-1000-0123456789ab'));
  oldDir(f, path.join(f.tmpDir, 'hub-read-young1'), 100, 0.1);
  assert.deepStrictEqual(by(f.ds().scan(), 'temp').map((i) => path.basename(i.path)).sort(),
    ['hub-read-aB3dE9', 'maestro-link-codex-123456', 'maestro-link-cwd-Zz9Y8x', 'mm-localimg-1000-0123456789ab'].sort());
});

test('leaf staging: a confirmed file replaced by an atomic rename between the check and the move is not deleted', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-stage0'));
  let moved = null;
  const ds = f.ds({ beforeWipe: (m) => { moved = m; }, beforeLeaf: (rel) => {
    if (rel !== 'a') return;
    fs.writeFileSync(path.join(path.dirname(moved), 'new-a'), 'impostor');
    fs.renameSync(path.join(path.dirname(moved), 'new-a'), path.join(moved, 'a'));
  } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed since you confirmed it');
  const h = r.failed[0].holding;
  assert.ok(h);
  const staged = fs.readdirSync(path.join(h, 'staged'));
  assert.strictEqual(staged.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(h, 'staged', staged[0]), 'utf8'), 'impostor');
  assert.ok(!fs.existsSync(dir));
});

test('dir staging: a confirmed empty folder swapped for a new empty one right before it is staged is not removed', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-dirsw0'));
  fs.mkdirSync(path.join(dir, 'empty'));
  f.age(dir, 5);
  let moved = null;
  const ds = f.ds({ beforeWipe: (m) => { moved = m; }, beforeDir: (rel) => {
    if (rel !== 'empty') return;
    fs.renameSync(path.join(moved, 'empty'), path.join(path.dirname(moved), 'away'));
    fs.mkdirSync(path.join(moved, 'empty'));
  } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  const h = r.failed[0].holding;
  assert.ok(h, 'failure names the holding folder');
  assert.ok(fs.statSync(path.join(h, 'away')).isDirectory(), 'the renamed-away folder is untouched');
  const staged = fs.readdirSync(path.join(h, 'staged'));
  assert.strictEqual(staged.length, 1);
  assert.ok(fs.statSync(path.join(h, 'staged', staged[0])).isDirectory(), 'the new folder survives');
  const rec = JSON.parse(fs.readFileSync(path.join(h, 'recovery.json'), 'utf8'));
  assert.deepStrictEqual(rec.entries.filter((e) => e.was === 'empty'), [{ staged: 'staged/' + staged[0], was: 'empty' }]);
});

test('recovery.json: two changed files kept in staged are mapped back to their original relative paths', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-recov0'));
  f.make(path.join(dir, 'b'), 10, 5); f.age(dir, 5);
  let moved = null;
  const ds = f.ds({ beforeWipe: (m) => { moved = m; }, beforeLeaf: (rel) => {
    if (rel === 'a' || rel === 'b') fs.writeFileSync(path.join(moved, rel), 'changed content that is longer');
  } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  const h = r.failed[0].holding;
  const file = path.join(h, 'recovery.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(rec.item, it.path);
  assert.match(rec.note, /move these back by hand/);
  const a = rec.entries.find((e) => e.was === 'a'), b = rec.entries.find((e) => e.was === 'b');
  assert.ok(a && b);
  assert.strictEqual(fs.readFileSync(path.join(h, a.staged), 'utf8'), 'changed content that is longer');
  assert.strictEqual(fs.readFileSync(path.join(h, b.staged), 'utf8'), 'changed content that is longer');
});

test('holding folders are never offered and are listed as recovery entries in notSafe', () => {
  const f = fixture();
  f.make(path.join(f.models, '.removed', 'old.gguf'), 1000, 3);
  f.make(path.join(f.models, '.removed', '.mm-clear-xxxx', 'x', 'left.bin'), 500, 3);
  f.make(path.join(f.tmpDir, '.mm-clear-yyyy', 'x', 'left.bin'), 500, 3);
  const s = f.ds().scan();
  assert.deepStrictEqual(s.items.map((i) => path.basename(i.path)), ['old.gguf']);
  assert.ok(!s.items.some((i) => i.path.includes('.mm-clear-')));
  const rec = s.notSafe.filter((n) => n.recovery === true);
  assert.deepStrictEqual(rec.map((n) => path.basename(n.path)).sort(), ['.mm-clear-xxxx', '.mm-clear-yyyy']);
  assert.ok(rec.every((n) => n.id === undefined));
  assert.ok(s.notSafe.filter((n) => !n.recovery).every((n) => !n.path.includes('.mm-clear-')));
});

test('recovery list: when the hook for an entry runs, recovery.json already maps that entry and every earlier one', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-map001'));
  f.make(path.join(dir, 'b'), 10, 5); f.make(path.join(dir, 'sub', 'c'), 10, 5); f.age(dir, 5);
  let moved = null;
  const seen = [], snaps = [];
  const hook = (rel) => {
    seen.push(rel);
    const rec = JSON.parse(fs.readFileSync(path.join(path.dirname(moved), 'recovery.json'), 'utf8'));
    snaps.push(rec.entries.map((e) => e.was));
    assert.strictEqual(rec.item, path.join(f.tmpDir, 'hub-read-map001'));
    assert.match(rec.note, /move these back by hand/);
    assert.ok(rec.entries.some((e) => e.staged === 'x' && e.was === '.'), 'the top item is mapped');
    for (const w of seen) assert.ok(rec.entries.some((e) => e.was === w && /^staged\/\d+$/.test(e.staged)), `${w} is mapped when its hook runs`);
  };
  const ds = f.ds({ beforeWipe: (m) => { moved = m; }, beforeLeaf: hook, beforeDir: hook });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.strictEqual(r.removed.length, 1, JSON.stringify(r.failed));
  assert.deepStrictEqual(seen.slice().sort(), ['a', 'b', 'sub', 'sub/c']);
  assert.ok(snaps.length === 4 && snaps.every((s, i) => s.length === i + 2), 'the list grows by one entry before each move');
  assert.ok(!fs.existsSync(path.dirname(moved)), 'success leaves no holding folder');
});

test('recovery list: a crash after the first staging leaves recovery.json on disk mapping the staged name to its original path', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return t.skip('root ignores folder permissions');
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-crash0'));
  f.make(path.join(dir, 'b'), 10, 5); f.age(dir, 5);
  let moved = null, calls = 0, holdingDir = null;
  const ds = f.ds({ beforeWipe: (m) => { moved = m; holdingDir = path.dirname(m); }, beforeLeaf: (rel) => {
    calls++;
    if (calls === 2) { fs.chmodSync(holdingDir, 0o500); throw new Error('simulated stop'); }   // nothing more can be written afterwards
  } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  fs.chmodSync(holdingDir, 0o700);
  assert.deepStrictEqual(r.removed, []);
  const rec = JSON.parse(fs.readFileSync(path.join(holdingDir, 'recovery.json'), 'utf8'));
  // the first entry was staged (and deleted after its check) before the stop: its staged name is mapped to its original path
  assert.ok(rec.entries.some((e) => e.staged === 'x' && e.was === '.'));
  const st = rec.entries.filter((e) => e.staged !== 'x');
  assert.deepStrictEqual(st.map((e) => e.staged), ['staged/1', 'staged/2']);
  assert.deepStrictEqual(st.map((e) => e.was).sort(), ['a', 'b']);
});

test('recovery list: a mapping write that fails means no rename and the item fails with the recovery message', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-read-nowri1'));
  const ds = f.ds({ writeRecovery: () => { throw new Error('disk full'); } });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'the recovery list could not be written');
  assert.ok(fs.existsSync(path.join(dir, 'a')), 'the item was not moved');
  assert.ok(!fs.existsSync(path.join(r.failed[0].holding, 'x')));

  // the second write (first staging) fails: the top item is in holding, nothing was staged, nothing deleted
  const dir2 = oldDir(f, path.join(f.tmpDir, 'hub-read-nowri2'));
  let n = 0, h = null;
  const ds2 = f.ds({ beforeWipe: (m) => { h = path.dirname(m); }, writeRecovery: (hd, obj) => { if (++n === 2) throw new Error('disk full'); fs.writeFileSync(path.join(hd, 'recovery.json'), JSON.stringify(obj)); } });
  const it2 = by(ds2.scan(), 'temp').find((i) => i.path === dir2);
  const r2 = ds2.remove([it2.id], 'owner');
  assert.strictEqual(r2.failed[0].why, 'the recovery list could not be written');
  assert.ok(fs.existsSync(path.join(r2.failed[0].holding, 'x', 'a')), 'the file was not staged or deleted');
  assert.ok(!fs.existsSync(path.join(r2.failed[0].holding, 'staged', '1')));
});

test('recovery list: a fully successful removal leaves no holding folder, recovery files included', () => {
  const f = fixture();
  oldDir(f, path.join(f.tmpDir, 'hub-read-clean0'));
  f.make(path.join(f.tmpDir, 'hub-read-clean0', 'd', 'e'), 10, 5); f.age(path.join(f.tmpDir, 'hub-read-clean0'), 5);
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.strictEqual(r.removed.length, 1, JSON.stringify(r.failed));
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir).filter((n) => n.startsWith('.mm-clear-')), []);
});
