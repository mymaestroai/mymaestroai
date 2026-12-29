'use strict';
/**
 * model-files.js — the models folder, for the lead's local_model tool (actions files, fetch, remove_file) and for `add`.
 *
 *   folders / listFiles   the models folder (lib/local-models state: modelsFolder) and which local model entry uses each file
 *                         (compared by canonical path: a symlinked entry still protects its target)
 *   moveToRemoved         remove_file: MOVES a file nobody uses into <modelsFolder>/.removed (a folder this hub owns; never a direct
 *                         delete) and writes what it moved, and when, into .removed/manifest.json; journaled as store 'modelfiles'
 *                         (key modelfiles.<name>) so the chat's strip shows it with Undo; adapterFor() is that store's restore adapter
 *   expire / schedule     an hourly timer deletes ONLY the files the manifest lists, at their recorded removal time + removedKeepDays
 *                         (a setting, 7); anything in .removed that is not in the manifest is never touched
 *   links                 a symlink anywhere between the models folder and a file refuses remove_file, restore and the download
 *                         (the models folder itself may be a link: it is resolved once)
 *   fitFor                `add` of a model file larger than the free graphics memory (of its own card, when it has one): '--fit on' when this install's llama-server
 *                         supports it (found out by running `<llama-server> --help` once, cached), else nothing
 *   bindJob / jobFinished the fetch's pending record is bound to the runner's job id (data/model-fetch/job-<id>.json, written after
 *                         run() returned the id) and the hook lib/jobs calls when any job ends looks it up by job.id only
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const STORE = 'modelfiles';
const REMOVED_DIR = '.removed';
const MANIFEST = 'manifest.json';
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MODEL_EXT_RE = /\.(gguf|ninfer)$/i;
const LIST_MAX = 500;
const bytesText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);
const lm = () => require('./local-models').getLocalModels();
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const canon = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const okRel = (s) => typeof s === 'string' && s && !path.isAbsolute(s) && !CONTROL_RE.test(s) && !s.split(/[\\/]/).includes('..') && !s.split(/[\\/]/).includes('');

/** The models folder, the hub-owned '.removed' folder inside it and the days a removed file is kept. s: the local-models state. */
function foldersOf(s) {
  const root = path.resolve(s.modelsFolder);
  return { root, removed: path.join(root, REMOVED_DIR), keepDays: s.removedKeepDays, problem: null };
}
const folders = (state) => foldersOf(state || lm().state());
/** The models folder's canonical path (it may itself be a link: resolved once), or null when it is not there. */
function realRoot(root) { try { const r = fs.realpathSync(root); return fs.statSync(r).isDirectory() ? r : null; } catch { return null; } }

/**
 * lstat every component of rel under base (a canonical folder). { abs, st } for a path that is there with no link in it,
 * { missing: true } when a component does not exist, { error } when a component is a link (or a file where a folder must be).
 */
function walkRel(base, rel) {
  const parts = String(rel).split(/[\\/]/).filter(Boolean);
  let cur = base, st = null;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    st = lstatOf(cur);
    if (!st) return { missing: true };
    if (st.isSymbolicLink()) return { error: `${parts.slice(0, i + 1).join('/')} is a link (symbolic link), and links are not followed` };
    if (i < parts.length - 1 && !st.isDirectory()) return { error: `${parts.slice(0, i + 1).join('/')} is not a folder` };
  }
  return { abs: cur, st };
}
/** Makes the folders of relDir under base one by one, refusing a link in the way. Returns the folder's path; throws a plain Error. */
function mkdirSafe(base, relDir) {
  let cur = base;
  for (const part of String(relDir).split(/[\\/]/).filter((x) => x && x !== '.')) {
    cur = path.join(cur, part);
    const st = lstatOf(cur);
    if (!st) { fs.mkdirSync(cur, { mode: 0o755 }); continue; }
    if (st.isSymbolicLink()) throw new Error(`${path.relative(base, cur)} is a link (symbolic link), and links are not followed`);
    if (!st.isDirectory()) throw new Error(`${path.relative(base, cur)} is not a folder`);
  }
  return cur;
}

function walk(dir, { max = 4000, depth = 6 } = {}) {
  const out = [];
  const go = (d, n) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= max) return;
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (n === 0 && e.name === REMOVED_DIR) continue; if (n < depth) go(p, n + 1); continue; }
      if (!e.isFile()) continue;
      let st; try { st = fs.statSync(p); } catch { continue; }
      out.push({ abs: p, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  go(dir, 0);
  return out.map((f) => ({ ...f, rel: path.relative(dir, f.abs) }));
}

const shardRe = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
/** canonical path -> id of the local model that uses it (a model file, its projector, its draft model, and every part of a split file). */
function usageMap(models) {
  const used = new Map();
  const set = (p, id) => { if (!used.has(p)) used.set(p, id); };
  const add = (p, id) => {
    if (!p || !path.isAbsolute(p)) return;
    const plain = path.resolve(p), real = canon(p);
    set(plain, id); set(real, id);
    const m = shardRe.exec(path.basename(real)) || shardRe.exec(path.basename(plain));
    if (m) {
      const n = parseInt(m[3], 10);
      for (const dir of new Set([path.dirname(plain), path.dirname(real)])) {
        for (let i = 1; i <= n && i <= 999; i++) {
          const part = path.join(dir, `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`);
          set(part, id); set(canon(part), id);
        }
      }
    }
  };
  for (const m of models) { add(m.path, m.id); add(m.mmproj, m.id); add(m.draft, m.id); }
  return used;
}

function listFiles(state, models) {
  const f = foldersOf(state);
  const used = usageMap(models);
  let free = null; try { free = require('./model-fetch').freeBytesOf(f.root); } catch { /* unknown */ }
  const real = realRoot(f.root);
  const all = (real ? walk(real) : []).sort((a, b) => a.rel.localeCompare(b.rel));
  const files = all.slice(0, LIST_MAX).map((x) => ({
    name: x.rel, size: x.size, sizeText: bytesText(x.size),
    usedBy: used.get(canon(x.abs)) || 'not used',
    ...(x.rel.endsWith('.part') ? { partial: true } : {}),
  }));
  return { folder: f.root, removedFolder: f.removed, keepDays: f.keepDays, freeBytes: free, files, more: Math.max(0, all.length - files.length) };
}

/**
 * Where a name is, or { error }. The name is as `files` shows it (relative to the models folder), or a bare file name when exactly
 * one file in the models folder has it. Every component is lstat'ed: a link anywhere refuses.
 */
function locate(state, models, name) {
  const f = foldersOf(state);
  const given = String(name || '').trim();
  if (!given) return { error: 'Which file? Use files to see the names.' };
  if (CONTROL_RE.test(given)) return { error: 'The file name holds a control character, which is not allowed.' };
  if (path.isAbsolute(given) || given.split(/[\\/]/).includes('..')) return { error: 'Give the file name as files shows it (relative to the models folder).' };
  const real = realRoot(f.root);
  if (!real) return { error: `Not removed: the models folder ${f.root} is not there.` };
  let rel = given;
  if (!/[\\/]/.test(given)) {
    const same = walk(real).filter((x) => path.basename(x.rel) === given).map((x) => x.rel).sort();
    if (same.length > 1) return { error: `Not removed: ${same.length} files are called ${given} (${same.join(', ')}). Give the full name as files shows it.` };
    if (same.length === 1) rel = same[0];
  }
  if (rel.split(/[\\/]/)[0] === REMOVED_DIR) return { error: `Not removed: ${rel} is in the folder the hub keeps removed files in, not a model file.` };
  const chk = walkRel(real, rel);
  if (chk.missing) return { error: `Not removed: there is no file called ${given} in the models folder. Use files to see the names.` };
  if (chk.error) return { error: `Not removed: ${chk.error}.` };
  if (!chk.st.isFile()) return { error: `Not removed: ${rel} is not a plain file.` };
  const used = usageMap(models).get(canon(chk.abs));
  if (used) return { error: `Not removed: ${rel} is used by the local model ${used}. Remove or change that model first.` };
  return { abs: chk.abs, rel, size: chk.st.size, mtimeMs: chk.st.mtimeMs, root: f.root, real, removed: path.join(real, REMOVED_DIR), keepDays: f.keepDays };
}

// ── The manifest: what this hub moved into .removed, and when. Only these files are ever deleted. ─────────
/** { items: [{ name, movedAs, movedAt, size }] } of a .removed folder; unreadable or invalid = nothing listed (so nothing is deleted). */
function readManifest(removedDir) {
  const file = path.join(removedDir, MANIFEST);
  try {
    const st = lstatOf(file);
    if (!st || !st.isFile()) return { items: [] };
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = (Array.isArray(m && m.items) ? m.items : []).filter((x) => x && okRel(x.movedAs) && okRel(x.name) && Number.isFinite(Number(x.movedAt)) && x.movedAs !== MANIFEST)
      .map((x) => ({ name: x.name, movedAs: x.movedAs, movedAt: Number(x.movedAt), size: Number(x.size) || 0 }));
    return { items };
  } catch { return { items: [] }; }
}
function writeManifest(removedDir, items) {
  const file = path.join(removedDir, MANIFEST), tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
/** Makes sure <real>/.removed is a real folder (not a link). Throws a plain Error. */
function ensureRemoved(real) {
  const dir = path.join(real, REMOVED_DIR);
  const st = lstatOf(dir);
  if (!st) fs.mkdirSync(dir, { mode: 0o755 });
  else if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${REMOVED_DIR} in the models folder is not a plain folder (a link or a file): left alone`);
  return dir;
}

/** The journal's value for a file: where it is. */
const placeOf = (root, name) => ({ root, name, where: 'models' });
function removedName(removedDir, rel) {
  let cand = rel;
  for (let i = 0; cand === MANIFEST || lstatOf(path.join(removedDir, cand)); i++) cand = `${rel}.${Date.now().toString(36)}${i ? `-${i}` : ''}`;
  return cand;
}
function moveFile(from, to) {
  try { fs.renameSync(from, to); }
  catch (e) { throw new Error(e.code === 'EXDEV' ? 'the file cannot be moved within the models folder (another disk)' : e.message); }
}

/**
 * remove_file after Confirm: the file moves into <models>/.removed (kept removedKeepDays), listed in the manifest, journaled with a
 * restore. actor: the journal actor. Resolves { ok, ids, history } or { error }.
 */
async function moveToRemoved(name, { state, models, journal, actor, why = null, now = Date.now }) {
  const loc = locate(state, models, name);
  if (loc.error) return { error: loc.error };
  let removedDir;
  try { removedDir = ensureRemoved(loc.real); } catch (e) { return { error: `Not removed: ${e.message}.` }; }
  const movedAs = removedName(removedDir, loc.rel);
  const key = `${STORE}.${loc.rel}`;
  const before = placeOf(loc.root, loc.rel);
  const after = { root: loc.root, name: loc.rel, where: 'removed', movedAs, mtimeMs: Math.round(loc.mtimeMs) };
  const col = await journal.withActorCollect(actor, async () => {
    let entries;
    try { entries = journal.recordChange(STORE, [{ key, before, after }], { actor, why, pending: true }); }
    catch (e) { return { error: `Not removed: the change journal could not be written (${e.message}).` }; }
    const to = path.join(removedDir, movedAs);
    let moved = false;
    try {
      mkdirSafe(removedDir, path.dirname(movedAs));
      moveFile(loc.abs, to); moved = true;
      const m = readManifest(removedDir);
      m.items.push({ name: loc.rel, movedAs, movedAt: now(), size: loc.size });
      writeManifest(removedDir, m.items);
    } catch (e) {
      if (moved) { try { fs.renameSync(to, loc.abs); } catch { /* left in .removed, unlisted: never deleted */ } }
      try { journal.recordFailure(entries); } catch { /* best effort */ }
      return { error: `Not removed: ${e.message}.` };
    }
    journal.commit(entries);
    return { ok: true, entries };
  });
  const r = col.result || {};
  if (r.error) return { error: r.error };
  return { ok: true, ids: col.ids || [], history: col.history !== false, size: loc.size, movedAs, removed: loc.removed };
}

/** The 'modelfiles' store's restore adapter for lib/settings-journal (e: the journal entry; j: { recordChange, commit, recordFailure }). */
function adapterFor(e, j) {
  const a = e.after, b = e.before;
  if (!a || !b || a.where !== 'removed' || b.where !== 'models' || !path.isAbsolute(String(a.root || '')) || !okRel(a.name) || !okRel(a.movedAs)) return null;
  const places = () => {
    const real = realRoot(a.root);
    if (!real) return { error: 'The models folder is not there.' };
    const from = walkRel(real, a.name);                                          // where it was
    const to = walkRel(real, `${REMOVED_DIR}/${a.movedAs}`);                     // where it is now
    return { real, from, to, removedDir: path.join(real, REMOVED_DIR) };
  };
  return {
    read: () => {
      const p = places();
      if (p.error) return undefined;
      const here = !p.from.missing, there = !p.to.missing;
      if (there && !here) return a;
      if (here && !there) return b;
      return undefined;
    },
    write: (v) => {
      if (!v || v.where !== 'models') return { ok: false, error: 'The saved record does not match this file.' };
      const p = places();
      if (p.error) return { ok: false, error: p.error };
      if (p.from.error) return { ok: false, error: `${p.from.error}: nothing was put back.` };
      if (!p.from.missing) return { ok: false, error: 'A file with that name is in the models folder again, so the removed one was left where it is.' };
      if (p.to.missing) return { ok: false, error: 'The removed file is gone (it was deleted after its days in the removed folder).' };
      if (p.to.error) return { ok: false, error: `${p.to.error}: nothing was put back.` };
      if (!p.to.st.isFile()) return { ok: false, error: 'The removed item is not a plain file: left where it is.' };
      const m = readManifest(p.removedDir);
      if (!m.items.some((x) => x.movedAs === a.movedAs)) return { ok: false, error: 'The hub has no record of moving that file into the removed folder, so it was left where it is.' };
      const entries = j.recordChange(STORE, [{ key: e.key, before: a, after: b }], { pending: true });
      try {
        mkdirSafe(p.real, path.dirname(a.name));
        moveFile(p.to.abs, path.join(p.real, a.name));
        if (Number(a.mtimeMs) > 0) { const t = new Date(Number(a.mtimeMs)); fs.utimesSync(path.join(p.real, a.name), t, t); }
      } catch (err) { try { j.recordFailure(entries); } catch { /* best effort */ } throw err; }
      try { writeManifest(p.removedDir, m.items.filter((x) => x.movedAs !== a.movedAs)); } catch { /* an entry without a file is dropped at expiry */ }
      j.commit(entries);
      return { ok: true };
    },
  };
}
/** A journal value in a few words (the strip and the pages). */
const summaryOf = (v) => (v && v.where === 'removed' ? 'moved to the removed folder' : 'in the models folder');

/**
 * Deletes the files the manifest lists whose removal time + keep days has passed. Only those, only inside <models>/.removed,
 * never through a link; a file that is in .removed but not in the manifest is never deleted. Returns the deleted names.
 */
function expire({ state, now = Date.now, log = () => {} } = {}) {
  const s = state || lm().state();
  const f = foldersOf(s);
  const out = [];
  const real = realRoot(f.root);
  if (!real) return out;
  const removedDir = path.join(real, REMOVED_DIR);
  const dst = lstatOf(removedDir);
  if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) return out;
  const m = readManifest(removedDir);
  if (!m.items.length) return out;
  const limit = Math.max(1, Number(f.keepDays) || 7) * DAY;
  const t = now();
  const keep = [];
  for (const it of m.items) {
    if (t - it.movedAt <= limit) { keep.push(it); continue; }
    const chk = walkRel(removedDir, it.movedAs);
    if (chk.missing || chk.error || !chk.st.isFile()) continue;      // gone, or not something the hub moved there: the entry is dropped, nothing is deleted
    try { fs.unlinkSync(chk.abs); out.push(it.movedAs); log(`[model-files] deleted ${it.movedAs} from removed (kept ${f.keepDays} days)`); }
    catch { keep.push(it); continue; }                                // retried next hour
    for (let d = path.dirname(chk.abs); d !== removedDir && path.relative(removedDir, d) && !path.relative(removedDir, d).startsWith('..'); d = path.dirname(d)) {
      try { fs.rmdirSync(d); } catch { break; }                       // not empty
    }
  }
  if (keep.length !== m.items.length) { try { writeManifest(removedDir, keep); } catch (e) { log(`[model-files] manifest not written: ${e.message}`); } }
  return out;
}
let timer = null, first = null;
/** An hourly timer (the pattern of lib/memory-health schedule()). */
function schedule({ tickMs = HOUR, firstDelayMs = 3 * 60 * 1000, expireFn = expire, log = (...a) => console.log(...a) } = {}) {
  stop();
  const tick = () => { try { expireFn({ log }); } catch (e) { log(`[model-files] expiry failed: ${e.message}`); } };
  first = setTimeout(tick, firstDelayMs); if (first.unref) first.unref();
  timer = setInterval(tick, tickMs); if (timer.unref) timer.unref();
  return true;
}
function stop() { if (first) clearTimeout(first); if (timer) clearInterval(timer); first = timer = null; }

// ── --fit and the free graphics memory ──────────────────────────────────────────────────────────────
const fitCache = new Map();   // "<path>|<mtime>" -> boolean
/** Does this llama-server know --fit? Found out by running `<bin> --help` once (10 s limit) and cached; never assumed. */
function fitSupported(bin, { run = null } = {}) {
  if (!bin) return false;
  let key = bin;
  try { key = `${bin}|${fs.statSync(bin).mtimeMs}`; } catch { return false; }
  if (fitCache.has(key)) return fitCache.get(key);
  let out = '';
  try {
    const env = { ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
    out = run ? String(run(bin)) : execFileSync(bin, ['--help'], { timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, env });
  } catch (e) { out = `${(e && e.stdout) || ''}${(e && e.stderr) || ''}`; }   // some builds exit non-zero after printing help
  const yes = /(?:^|[\s,|])--fit(?=[\s,=[]|$)/m.test(out);
  fitCache.set(key, yes);
  return yes;
}
/** Free graphics memory in bytes (all NVIDIA GPUs together; with id, that one card's UUID only), or null when there is no nvidia-smi or it does not answer in 5 s.
 *  run(args) may stand in for nvidia-smi: it gets the argument list and returns the text. */
function freeGpuBytes({ run = null, id = null } = {}) {
  try {
    if (id != null && !/^GPU-[0-9a-fA-F-]{8,}$/.test(String(id))) return null;   // not a card's UUID: nothing is asked
    const args = [...(id ? [`--id=${id}`] : []), '--query-gpu=memory.free', '--format=csv,noheader,nounits'];
    const out = run ? String(run(args)) : execFileSync('nvidia-smi', args, { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const nums = out.split('\n').map((l) => parseInt(l.trim(), 10)).filter((n) => Number.isFinite(n) && n >= 0);
    return nums.length ? nums.reduce((a, b) => a + b, 0) * 1024 * 1024 : null;
  } catch { return null; }
}
/** The size of a model file; a split file (…-00001-of-0000N.gguf) counts every part. */
function modelBytes(p) {
  try {
    const m = shardRe.exec(path.basename(p));
    if (!m) return fs.statSync(p).size;
    let n = 0;
    for (let i = 1; i <= parseInt(m[3], 10); i++) { try { n += fs.statSync(path.join(path.dirname(p), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`)).size; } catch { /* a missing part */ } }
    return n;
  } catch { return 0; }
}
/**
 * add / fetch registration: a llama.cpp record with no extraArgs whose model file is larger than the free graphics memory gets
 * '--fit on' when the install's llama-server supports it. Returns { args, note } or null. deps: { llamaServer, freeGpu(), fit(bin) }.
 */
function fitFor(rec, deps = {}) {
  try {
    if (!rec || rec.engine !== 'llama.cpp' || rec.extraArgs || !rec.path) return null;
    const free = deps.freeGpu ? deps.freeGpu(rec.gpu || null) : freeGpuBytes({ id: rec.gpu || null, run: deps.run || null });   // a chosen card: that card's free memory only
    if (free == null) return null;                                   // no nvidia-smi: the check is skipped
    const size = modelBytes(rec.path);
    if (!(size > free)) return null;
    const bin = deps.llamaServer ? deps.llamaServer() : (lm().detect().llamaServer || {}).path;
    if (!(deps.fit ? deps.fit(bin) : fitSupported(bin))) return null;
    return { args: '--fit on', note: `The model file (${bytesText(size)}) is larger than ${rec.gpu ? 'the free memory of its graphics card' : 'the free graphics memory'} (${bytesText(free)}), so "--fit on" is set in the extra arguments: llama.cpp then fits the model into the memory it has.` };
  } catch { return null; }
}

// ── The fetch's pending record and the job-end hook ──────────────────────────────────────────────────
const specDirOf = (dataDir) => path.join(dataDir, 'model-fetch');
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Writes the download spec (the file lib/model-fetch.js reads; a random token as its name) before the job starts; returns its file. */
function writeSpec(dataDir, spec) {
  const dir = specDirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${crypto.randomBytes(8).toString('hex')}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(spec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}
/** The pending record of a job id (inside <dataDir>/model-fetch only), or null for an id that is not a plain id. */
const pendingFileOf = (dataDir, jobId) => (JOB_ID_RE.test(String(jobId == null ? '' : jobId)) ? path.join(specDirOf(dataDir), `job-${jobId}.json`) : null);
/**
 * Binds what to do when the job ends to the runner's job id: written AFTER run() returned the id. spec: the download spec (with
 * `register` when the owner gave an id); specFile: the token file the script reads (removed with the record). Returns the file.
 */
function bindJob(dataDir, jobId, spec, specFile) {
  const file = pendingFileOf(dataDir, jobId);
  if (!file) throw new Error('the job has no usable id');
  fs.mkdirSync(specDirOf(dataDir), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...spec, jobId: String(jobId), specFile: specFile ? path.basename(specFile) : null }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}
function entryFromSpec(spec) {
  const r = spec.register;
  const names = (spec.files || []).map((f) => f.name);
  const nin = names.filter((n) => /\.ninfer$/i.test(n));
  const gg = names.filter((n) => /\.gguf$/i.test(n) && !/mmproj/i.test(n));
  const proj = names.filter((n) => /\.gguf$/i.test(n) && /mmproj/i.test(n));
  let main = null, engine = 'llama.cpp';
  if (nin.length === 1 && !gg.length) { main = nin[0]; engine = 'ninfer'; }
  else if (nin.length) return { error: 'the download holds more than one model file' };
  else {
    const firsts = gg.filter((n) => { const m = shardRe.exec(n); return !m || m[2] === '00001'; });
    if (firsts.length === 1) main = firsts[0];
    else return { error: firsts.length ? 'the download holds more than one model, so which one to use is for you to say' : 'the download holds no model file' };
  }
  const rec = { id: r.id, name: r.name || r.id, engine, path: path.join(spec.dest, main) };
  if (engine === 'llama.cpp' && proj.length === 1) rec.mmproj = path.join(spec.dest, proj[0]);
  return { rec };
}
/**
 * Called by lib/jobs when ANY job ends (j: the job record; dataDir: the runner's data folder). The pending record is looked up by
 * j.id only (data/model-fetch/job-<id>.json; the command text is never read) and claimed once by renaming it, so a second call (a hub
 * restart that finds the job ended) does nothing. A finished job (exit 0) whose record names an id is registered as the owner
 * confirmed on the fetch card (the same journaled write as `add`, who: the lead). Never throws.
 * Returns a sentence for the job's notice ('' for any other job).
 */
function jobFinished(j, { dataDir, models = null, journal = null, emit = null, rediscover = null, fit = {} } = {}) {
  try {
    const file = pendingFileOf(dataDir, j && j.id);
    if (!file) return '';
    const claimed = `${file}.claimed`;
    try { fs.renameSync(file, claimed); } catch { return ''; }           // none, or another call has it
    let spec; try { spec = JSON.parse(fs.readFileSync(claimed, 'utf8')); } catch { spec = null; }
    try { fs.unlinkSync(claimed); } catch { /* gone */ }
    if (spec && typeof spec.specFile === 'string' && /^[0-9a-f]{16}\.json$/.test(spec.specFile)) { try { fs.unlinkSync(path.join(specDirOf(dataDir), spec.specFile)); } catch { /* gone */ } }
    const r = spec && spec.register;
    if (!r || !r.id) return '';
    if (j.status !== 'finished' || j.exitCode !== 0) return `local/${r.id} was not added because the download did not finish.`;
    const lmi = models || lm();
    const lmMod = require('./local-models');
    const built = entryFromSpec(spec);
    if (built.error) return `local/${r.id} was not added: ${built.error}.`;
    for (const x of [built.rec.path, built.rec.mmproj].filter(Boolean)) if (!fs.existsSync(x)) return `local/${r.id} was not added: ${x} is not there.`;
    if (lmi.models.get(r.id)) return `local/${r.id} was not added: a local model with that id exists now.`;
    const fitted = fitFor({ ...built.rec, engine: built.rec.engine }, fit);
    if (fitted) built.rec.extraArgs = fitted.args;
    let rec; try { rec = lmMod.validateModel(built.rec); } catch (e) { return `local/${r.id} was not added: ${e.message}.`; }
    for (const x of lmi.models.list()) if ((x.aliases || []).concat(x.id).some((a) => a === rec.id)) return `local/${r.id} was not added: "${rec.id}" is already used by the local model ${x.id}.`;
    const jr = journal || require('./settings-journal');
    const actor = { kind: 'lead', agent: r.agent || j.owner, user: r.user, why: 'Added after the owner confirmed the model download on a card' };
    let ids = [], history = true;
    const res = jr.withActor(actor, () => {
      let entries;
      try { entries = jr.recordChange('localmodels', [{ key: `localmodels.${rec.id}`, before: undefined, after: rec }], { actor, why: actor.why, pending: true }); }
      catch (e) { return { error: `the change journal could not be written (${e.message})` }; }
      try { lmi.models.upsert(rec); } catch (e) { try { jr.recordFailure(entries); } catch { /* best effort */ } return { error: e.message }; }
      history = jr.commit(entries) !== false;
      ids = history ? entries.map((e) => e.id) : [];
      return { ok: true, restorable: entries.every((e) => e.restorable !== false) };
    });
    if (res.error) return `local/${r.id} was not added: ${res.error}.`;
    try { const p = lmi.apply(); if (p && p.catch) p.catch(() => {}); } catch { /* the page's Apply catches up */ }
    try { const p = rediscover ? rediscover() : require('./model-discovery').runDiscovery({ again: true }); if (p && p.catch) p.catch(() => {}); } catch { /* the periodic run catches up */ }
    if (ids.length) { try { (emit || ((x) => require('./hub-events').events.publish('settings_changed', { agent: actor.agent, ids: x })))(ids); } catch { /* the journal has it */ } }
    return `Added as local/${rec.id}, as the owner confirmed on the fetch card.${fitted ? ` ${fitted.note}` : ''}${ids.length && res.restorable ? ' The chat strip has Undo for it.' : ' It has no Undo in the chat.'}`;
  } catch (e) {
    return `The model was not added: ${e.message}.`;
  }
}

module.exports = {
  STORE, REMOVED_DIR, foldersOf, folders, listFiles, locate, usageMap, moveToRemoved, adapterFor, summaryOf, expire, schedule, stop,
  readManifest, walkRel, mkdirSafe, realRoot,
  fitSupported, freeGpuBytes, modelBytes, fitFor, specDirOf, writeSpec, bindJob, pendingFileOf, entryFromSpec, jobFinished, bytesText, MODEL_EXT_RE,
};
