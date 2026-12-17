import re
p='/tmp/anvil-space/lib/disk-space.js'
s=open(p).read()
def rep(a,b):
    global s
    assert a in s, a[:60]
    s=s.replace(a,b,1)

rep("const idOf = (category, rel) => crypto.createHash('sha256').update(`${category}\\0${rel}`).digest('hex').slice(0, 16);",
"""/** id = sha256(category \\0 real path of the category root \\0 rel \\0 dev:ino of the item (lstat)): a different file placed at the same path gets a new id. */
const idOf = (category, rootReal, rel, dev, ino) => crypto.createHash('sha256').update(`${category}\\0${rootReal}\\0${rel}\\0${dev}:${ino}`).digest('hex').slice(0, 16);""")
rep("Categories (ids are sha256(category \\0 path relative to the category root), 16 hex)","Categories (ids are sha256(category \\0 real category root \\0 relative path \\0 dev:ino), 16 hex)")
rep("  const log = typeof deps.log === 'function' ? deps.log : () => {};",
"""  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const uidOf = () => (typeof deps.uid === 'function' ? deps.uid() : typeof deps.uid === 'number' ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null));""")
rep("return { ok: true, real, st };","return { ok: true, real, st, rootReal };")
rep("""    for (const n of entriesOf(pdir)) {
      const tmpCopy = n.startsWith('-tmp-');
      const removedAgent = n.startsWith(wsPrefix) && !live.some((l) => n === l || n.startsWith(l + '-'));
      if (tmpCopy || (removedAgent && agents.length > 0 && agentsOk)) add('claude-sessions', pdir, path.join(pdir, n));
    }""","""    // a '-tmp-' folder is proposed only when it is old (more than 14 days, a capped walk does not count) and nothing directly in tmpDir still has its name
    const tmpSources = entriesOf(tmpDir).map((e) => mangle(path.join(tmpDir, e)));
    const sourceAlive = (n) => tmpSources.some((m) => n === m || n.startsWith(m + '-'));
    for (const n of entriesOf(pdir)) {
      const tmpCopy = n.startsWith('-tmp-');
      const removedAgent = n.startsWith(wsPrefix) && !live.some((l) => n === l || n.startsWith(l + '-'));
      if (tmpCopy && !removedAgent) { if (!sourceAlive(n)) add('claude-sessions', pdir, path.join(pdir, n), { minMtime: now() - JOB_DAYS * DAY, gated: true }); }
      else if (tmpCopy || (removedAgent && agents.length > 0 && agentsOk)) add('claude-sessions', pdir, path.join(pdir, n));
    }""")
rep("""if (/^(hub-|maestro-link-|mm-localimg-)/.test(n) || /\\.part$/.test(n)) add('temp', tmpDir, path.join(tmpDir, n), { minMtime: young });
    add('temp', hubHome, path.join(hubHome, '.client-staging'), { minMtime: young });""","""if (/^(hub-|maestro-link-|mm-localimg-)/.test(n)) add('temp', tmpDir, path.join(tmpDir, n), { minMtime: young, gated: true });
    add('temp', hubHome, path.join(hubHome, '.client-staging'), { minMtime: young, gated: true });""")
rep("add('hub-logs', dir, path.join(dir, e.name), { logAge: true });","add('hub-logs', dir, path.join(dir, e.name), { logAge: true, gated: true });")
rep("""    const items = [];
    for (const c of candidates()) {
      const v = validate(c);
      if (!v.ok) continue;
      const w = walkSize(c.abs, v.st, budget);""","""    const items = [], seen = new Set();
    for (const c of candidates()) {
      const v = validate(c);
      if (!v.ok) continue;
      const id = idOf(c.category, v.rootReal, c.rel, v.st.dev, v.st.ino);
      if (seen.has(id)) continue;       // one id is never two items
      const w = walkSize(c.abs, v.st, budget);
      if (c.gated && w.approx) continue;   // an age rule needs the whole folder: a capped walk may have missed a newer file""")
rep("id: idOf(c.category, c.rel), category","id, category")
rep("        _c: c,\n      });","        _c: { ...c, dev: v.st.dev, ino: v.st.ino },\n      });\n      seen.add(id);")
open(p,'w').write(s)
