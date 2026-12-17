p='/tmp/anvil-space/lib/disk-space.js'
s=open(p).read()
a=s.index("  function appendLog(rec) {")
b=s.index("  function emptyRemoved(by) {")
new = r'''  /** Appends one record to the removal log. Returns false when it could not be written. */
  function appendLog(rec) {
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.appendFileSync(removalLogPath, JSON.stringify(rec) + '\n', { mode: 0o600 }); return true; }
    catch (e) { log(`disk-space: removal log not written: ${e.message}`); return false; }
  }

  /**
   * Removes the tree at p by hand: lstat only, links are unlinked and never followed, a directory is emptied and then rmdir'd,
   * anything on another device is skipped (state.foreign). Returns true when p is gone.
   */
  function wipe(p, st, dev, state) {
    if (st.dev !== dev) { state.foreign = true; return false; }
    if (st.isDirectory()) {
      let all = true;
      for (const name of fs.readdirSync(p)) {
        const c = path.join(p, name), cs = lstatOf(c);
        if (!cs) continue;
        if (!wipe(c, cs, dev, state)) all = false;
      }
      if (!all) return false;
      fs.rmdirSync(p);
      return true;
    }
    fs.unlinkSync(p);
    return true;
  }

  const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

  function removeItems(items, by) {
    const removed = [], failed = [];
    let freedBytes = 0, logError;
    const who = by === undefined ? null : by;
    for (const it of items) {
      const c = it._c;
      const base = { by: who, category: it.category, path: it.path, bytes: it.bytes };
      const stamp = () => new Date(now()).toISOString();
      const refuse = (why, error) => {
        if (!appendLog({ at: stamp(), ...base, phase: 'done', ok: false, error: error || why })) logError = 'the removal log could not be written';
        failed.push({ id: it.id, ok: false, why, path: it.path });
      };
      const v = validate(c);      // fresh lstat / realpath / deny right before deleting
      if (!v.ok) { refuse('gone or no longer safe', v.why); continue; }
      if (!sameFile(v.st, c)) { refuse('gone or no longer safe', 'replaced since the scan'); continue; }
      const uid = uidOf();
      if (uid !== null && uid !== undefined && v.st.uid !== uid) { refuse('not owned by this user'); continue; }
      const rootSt = lstatOf(v.rootReal);
      if (!rootSt || rootSt.dev !== v.st.dev) { refuse('on another disk'); continue; }

      if (!appendLog({ at: stamp(), ...base, phase: 'start' })) logError = 'the removal log could not be written';
      let holding = null, error = null, gone = false, foreign = false;
      try {
        holding = fs.mkdtempSync(path.join(v.rootReal, '.mm-clear-'));
        fs.chmodSync(holding, 0o700);
        const moved = path.join(holding, 'x');
        fs.renameSync(v.real, moved);
        const ms = lstatOf(moved);
        if (!sameFile(ms, v.st)) {
          // something else was at the path between the check and the move: put it back if we can
          let back = false;
          try { if (!lstatOf(v.real)) { fs.renameSync(moved, v.real); back = true; } } catch { /* stays in the holding folder */ }
          if (back) { try { fs.rmdirSync(holding); holding = null; } catch { /* reported below */ } }
          throw new Error('changed while removing');
        }
        const state = { foreign: false };
        gone = wipe(moved, ms, v.st.dev, state);
        foreign = state.foreign;
        if (gone) { fs.rmdirSync(holding); holding = null; }
      } catch (e) { error = e.message || String(e); }
      if (!error && foreign) error = 'another disk inside';
      const ok = gone && !error;
      const rec = { at: stamp(), ...base, phase: 'done', ok };
      if (error) rec.error = error;
      if (holding) rec.holding = holding;
      if (!appendLog(rec)) logError = 'the removal log could not be written';
      if (ok) { removed.push({ id: it.id, category: it.category, path: it.path, bytes: it.bytes }); freedBytes += it.bytes; }
      else failed.push({ id: it.id, ok: false, why: error || 'not removed', path: it.path, ...(holding ? { holding } : {}) });
    }
    return { removed, failed, freedBytes, ...(logError ? { logError } : {}) };
  }

  function remove(ids, by) {
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
    if (new Set(list).size !== list.length) return { removed: [], failed: [{ ok: false, why: 'duplicate ids' }], freedBytes: 0 };
    const { items } = collect();
    const byId = new Map(items.map((i) => [i.id, i]));
    const found = [], unknown = [];
    for (const id of list) { const it = byId.get(id); if (it) found.push(it); else unknown.push({ id, ok: false, why: 'gone or no longer safe' }); }
    const r = removeItems(found, by);
    return { ...r, failed: [...unknown, ...r.failed] };
  }

'''
s=s[:a]+new+s[b:]
open(p,'w').write(s)
