p='/tmp/anvil-space/test/disk-space.test.js'
s=open(p).read()
def rep(a,b,n=1):
    global s
    assert a in s, a[:70]
    s=s.replace(a,b,n)
rep("f.make(path.join(f.homeDir, '.claude', 'projects', '-tmp-anvil-space', 's.jsonl'), 700, 5);",
"f.make(path.join(f.homeDir, '.claude', 'projects', '-tmp-anvil-space', 's.jsonl'), 700, 20); f.age(path.join(f.homeDir, '.claude', 'projects', '-tmp-anvil-space'), 20);")
rep("  f.make(path.join(f.tmpDir, 'voice.part'), 150, 3);\n","  f.make(path.join(f.tmpDir, 'voice.part'), 150, 3);   // the bare *.part rule is gone: this is not proposed\n")
rep("['hub-fetch-1', 'voice.part']","['hub-fetch-1']")
rep("  f.make(path.join(proj, '-tmp-copy', 'a.jsonl'), 40);\n  f.make(path.join(proj, 'loose.txt'), 5);","  f.make(path.join(proj, '-tmp-copy', 'a.jsonl'), 40, 20); f.age(path.join(proj, '-tmp-copy'), 20);\n  f.make(path.join(proj, 'loose.txt'), 5);")
rep("  f.make(path.join(proj, '-tmp-copy', 'a.jsonl'), 40);\n  const names","  f.make(path.join(proj, '-tmp-copy', 'a.jsonl'), 40, 20); f.age(path.join(proj, '-tmp-copy'), 20);\n  const names")
# guess id test
rep("const guess = createHash('sha256').update('temp\\0hub-link-0').digest('hex').slice(0, 16);","const guess = createHash('sha256').update(`temp\\0${fs.realpathSync(f.tmpDir)}\\0hub-link-0\\0${fs.lstatSync(path.join(f.tmpDir, 'hub-link-0')).dev}:${fs.lstatSync(path.join(f.tmpDir, 'hub-link-0')).ino}`).digest('hex').slice(0, 16);")
# log test
rep("""  assert.strictEqual(lines.length, 2);
  for (const l of lines) { assert.strictEqual(l.by, 'sam'); assert.strictEqual(l.category, 'temp'); assert.strictEqual(l.ok, true); assert.ok(Date.parse(l.at)); }
  assert.deepStrictEqual(lines.map((l) => l.bytes).sort(), [100, 200]);""","""  // two records per item: the intent first (phase start), then the outcome (phase done)
  assert.strictEqual(lines.length, 4);
  assert.deepStrictEqual(lines.map((l) => l.phase), ['start', 'done', 'start', 'done']);
  for (const l of lines) { assert.strictEqual(l.by, 'sam'); assert.strictEqual(l.category, 'temp'); assert.ok(Date.parse(l.at)); assert.ok(l.path); }
  for (const l of lines.filter((x) => x.phase === 'done')) assert.strictEqual(l.ok, true);
  for (const l of lines.filter((x) => x.phase === 'start')) assert.ok(!('ok' in l));
  assert.deepStrictEqual(lines.filter((l) => l.phase === 'done').map((l) => l.bytes).sort(), [100, 200]);
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir).filter((n) => n.startsWith('.mm-clear-')), [], 'the holding folder is gone after success');""")
s+='''
// ── review round 1 ────────────────────────────────────────────────────────────────────────────────────
const oldDir = (f, p, bytes = 100, days = 5) => { f.make(path.join(p, 'a'), bytes, days); f.age(p, days); return p; };
const doneLines = (ds) => fs.readFileSync(ds.removalLogPath, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));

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
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-swap'));
  const ds = f.ds();
  const id = by(ds.scan(), 'temp')[0].id;
  fs.rmSync(dir, { recursive: true });
  oldDir(f, dir, 100);          // same path and name, a new folder (new inode)
  const again = by(ds.scan(), 'temp')[0];
  assert.notStrictEqual(again.id, id);
  const r = ds.remove([id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'gone or no longer safe');
  assert.ok(fs.existsSync(dir), 'the new folder is untouched');
});

test('remove refuses a list with duplicate ids, all of it', () => {
  const f = fixture();
  const a = oldDir(f, path.join(f.tmpDir, 'hub-a')), b = oldDir(f, path.join(f.tmpDir, 'hub-b'));
  const ds = f.ds();
  const items = ds.scan().items;
  const ida = items.find((i) => i.path === a).id, idb = items.find((i) => i.path === b).id;
  const r = ds.remove([ida, idb, ida], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0);
  assert.strictEqual(r.failed[0].why, 'duplicate ids');
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test('claude -tmp- folders: old with its source gone is proposed; old with the source still in tmpDir, and young, are not', () => {
  const f = fixture();
  const proj = path.join(f.homeDir, '.claude', 'projects');
  const mk = (name, days) => { f.make(path.join(proj, name, 's.jsonl'), 10, days); f.age(path.join(proj, name), days); };
  // folder names are the mangled path of the source, as the Claude client builds them
  const alive = mangle(path.join(f.tmpDir, 'copy-alive')), gone = mangle(path.join(f.tmpDir, 'copy-gone'));
  mk(alive, 30); mk(alive + '-sub', 30); mk(gone, 30); mk(mangle(path.join(f.tmpDir, 'copy-young')), 2);
  fs.mkdirSync(path.join(f.tmpDir, 'copy-alive'));
  fs.mkdirSync(path.join(f.tmpDir, 'copy-young'));
  const s = f.ds().scan();
  assert.deepStrictEqual(by(s, 'claude-sessions').map((i) => path.basename(i.path)), [gone]);
});

test('claude -tmp- folder: a capped walk is not proposed', () => {
  const f = fixture();
  const proj = path.join(f.homeDir, '.claude', 'projects');
  const name = '-tmp-bigcopy';
  for (let i = 0; i < 10; i++) f.make(path.join(proj, name, `s${i}`), 1, 30);
  f.age(path.join(proj, name), 30);
  assert.strictEqual(by(f.ds().scan(), 'claude-sessions').length, 1);
  assert.strictEqual(by(f.ds().scan({ maxEntries: 3 }), 'claude-sessions').length, 0);
});

test('temp and logs: a capped walk is not proposed (age rules need the whole folder); a bare *.part is never proposed', () => {
  const f = fixture();
  const dir = path.join(f.tmpDir, 'hub-big');
  for (let i = 0; i < 10; i++) f.make(path.join(dir, `n${i}`), 1, 5);
  f.age(dir, 5);
  f.make(path.join(f.tmpDir, 'download.part'), 10, 90);
  f.make(path.join(f.hubHome, 'logs', 'a.log'), 10, 20);
  assert.deepStrictEqual(f.ds().scan().items.map((i) => path.basename(i.path)).sort(), ['a.log', 'hub-big']);
  const capped = f.ds().scan({ maxEntries: 3 });
  assert.deepStrictEqual(capped.items.filter((i) => i.category === 'temp'), []);
  assert.strictEqual(capped.approx, true);
  // a folder with fewer entries than the cap, walked before the cap is hit, is still proposed
  assert.strictEqual(f.ds().scan({ maxEntries: 5 }).items.filter((i) => i.category === 'temp').length, 0);
  // hub-logs: a log file has no entries to walk, so only a spent budget caps it
  const spent = f.ds().scan({ maxEntries: 0 });
  assert.deepStrictEqual(spent.items.filter((i) => i.category === 'temp'), []);
});

test('safe delete: a nested link inside a removed folder is unlinked, its target stays, the holding folder is gone', () => {
  const f = fixture();
  const outside = path.join(f.root, 'precious'); f.make(path.join(outside, 'data.txt'), 50);
  const dir = path.join(f.tmpDir, 'hub-nest');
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
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-theirs'));
  const mine = typeof process.getuid === 'function' ? process.getuid() : 0;
  const ds = f.ds({ uid: () => mine + 1 });
  const it = by(ds.scan(), 'temp')[0];
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0);
  assert.strictEqual(r.failed[0].why, 'not owned by this user');
  assert.ok(fs.existsSync(dir));
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), ['hub-theirs'], 'no holding folder left');
  const l = doneLines(ds);
  assert.strictEqual(l[l.length - 1].ok, false);
  // the real uid works
  assert.strictEqual(f.ds({ uid: () => mine }).remove([it.id], 'owner').removed.length, 1);
});

test('safe delete: an item replaced between scan and remove is not deleted (the new file stays)', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-race'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, 'a new file');          // same path, now a different thing
  const r = ds.remove([it.id], 'owner');
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'gone or no longer safe');
  assert.strictEqual(fs.readFileSync(dir, 'utf8'), 'a new file');
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), ['hub-race']);
});

test('safe delete: a swap right after validation (during the move) is put back and reported "changed while removing"', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-late'));
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  // swap the path after the id was resolved and the first check passed: hook the first rename
  const realRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = function (a, b) {
    if (!swapped && a === dir) { swapped = true; fs.rmSync(dir, { recursive: true }); fs.writeFileSync(dir, 'impostor'); }
    return realRename.call(fs, a, b);
  };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.renameSync = realRename; }
  assert.ok(swapped);
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.failed[0].why, 'changed while removing');
  assert.strictEqual(fs.readFileSync(dir, 'utf8'), 'impostor', 'the new file is back where it was');
  assert.deepStrictEqual(fs.readdirSync(f.tmpDir), ['hub-late']);
});

test('safe delete: an error leaves what remains in the holding folder and reports its path', () => {
  const f = fixture();
  const dir = oldDir(f, path.join(f.tmpDir, 'hub-stuck'));
  f.make(path.join(dir, 'sub', 'b'), 10, 5); f.age(dir, 5);
  const ds = f.ds();
  const it = by(ds.scan(), 'temp')[0];
  const realUnlink = fs.unlinkSync;
  fs.unlinkSync = function (p) { if (String(p).endsWith(path.join('sub', 'b'))) throw new Error('EPERM: pretend'); return realUnlink.call(fs, p); };
  let r;
  try { r = ds.remove([it.id], 'owner'); } finally { fs.unlinkSync = realUnlink; }
  assert.deepStrictEqual(r.removed, []);
  assert.strictEqual(r.freedBytes, 0, 'bytes count only when fully gone');
  assert.match(r.failed[0].why, /pretend/);
  const holding = r.failed[0].holding;
  assert.ok(holding && path.dirname(holding) === f.tmpDir && path.basename(holding).startsWith('.mm-clear-'));
  assert.ok(fs.existsSync(path.join(holding, 'x', 'sub', 'b')));
  assert.strictEqual(fs.statSync(holding).mode & 0o777, 0o700);
  const l = doneLines(ds);
  assert.strictEqual(l[l.length - 1].ok, false);
  assert.strictEqual(l[l.length - 1].holding, holding);
});

test('log: an intent record before the removal, an outcome after; an unwritable log still removes and says logError', () => {
  const f = fixture();
  const a = oldDir(f, path.join(f.tmpDir, 'hub-l1'));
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
  oldDir(g, path.join(g.tmpDir, 'hub-l2'));
  fs.rmSync(g.dataDir, { recursive: true });
  fs.writeFileSync(g.dataDir, 'not a folder');
  const ds2 = g.ds();
  const id2 = by(ds2.scan(), 'temp')[0].id;
  const r = ds2.remove([id2], 'sam');
  assert.strictEqual(r.removed.length, 1);
  assert.strictEqual(r.logError, 'the removal log could not be written');
  assert.ok(!fs.existsSync(path.join(g.tmpDir, 'hub-l2')));
});
'''
open(p,'w').write(s)
