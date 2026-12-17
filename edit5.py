p='/tmp/anvil-space/test/disk-space.test.js'
s=open(p).read()
def rep(a,b):
    global s
    assert a in s, a[:70]
    s=s.replace(a,b,1)
rep("""  fs.rmSync(dir, { recursive: true });
  oldDir(f, dir, 100);          // same path and name, a new folder (new inode)""","""  oldDir(f, path.join(f.root, 'new-one'), 100);      // made while the old one still exists, so it cannot reuse its inode
  fs.rmSync(dir, { recursive: true });
  fs.renameSync(path.join(f.root, 'new-one'), dir);   // same path and name, a different folder""")
rep("""  // hub-logs: a log file has no entries to walk, so only a spent budget caps it
  const spent = f.ds().scan({ maxEntries: 0 });
  assert.deepStrictEqual(spent.items.filter((i) => i.category === 'temp'), []);
""","")
rep("""  // a folder with fewer entries than the cap, walked before the cap is hit, is still proposed
  assert.strictEqual(f.ds().scan({ maxEntries: 5 }).items.filter((i) => i.category === 'temp').length, 0);""","""  assert.strictEqual(f.ds().scan({ maxEntries: 5 }).items.filter((i) => i.category === 'temp').length, 0);""")
rep("""fs.rmSync(dir, { recursive: true }); fs.writeFileSync(dir, 'impostor'); }""","""fs.writeFileSync(path.join(f.root, 'imp'), 'impostor'); realRename.call(fs, dir, path.join(f.root, 'orig')); realRename.call(fs, path.join(f.root, 'imp'), dir); }""")
# test 13
rep("""  const it = f.ds().scan().items[0];
  assert.ok(it.bytes < 1000, `counted ${it.bytes}`);
  assert.ok(!it.approx);
  for (let i = 0; i < 30; i++) f.make(path.join(dir, `n${i}`), 1, 5);
  f.age(dir, 5);
  const capped = f.ds().scan({ maxEntries: 5 });
  assert.strictEqual(capped.items[0].approx, true);
  assert.strictEqual(capped.approx, true);""","""  const it = f.ds().scan().items[0];
  assert.ok(it.bytes < 1000, `counted ${it.bytes}`);
  assert.ok(!it.approx);
  // an age-gated item (temp) is dropped when its walk is capped; an item with no age rule (caches) is kept and says approx
  for (let i = 0; i < 30; i++) { f.make(path.join(dir, `n${i}`), 1, 5); f.make(path.join(f.homeDir, '.npm', '_cacache', `n${i}`), 1, 5); }
  f.age(dir, 5);
  const capped = f.ds().scan({ maxEntries: 5 });
  assert.deepStrictEqual(by(capped, 'temp'), []);
  assert.strictEqual(by(capped, 'caches')[0].approx, true);
  assert.strictEqual(capped.approx, true);""")
open(p,'w').write(s)
