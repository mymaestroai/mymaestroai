'use strict';
/**
 * model-files.js — the models folder, for the lead's local_model tool (actions files, fetch, remove_file) and for `add`.
 *
 *   folders / listFiles   the models folder (lib/local-models state: modelsFolder) and which local model entry uses each file
 *   moveToRemoved         remove_file: MOVES a file nobody uses into the 'removed' folder that sits beside the models folder (never a
 *                         direct delete); journaled as store 'modelfiles' (key modelfiles.<name>) so the chat's strip shows it with
 *                         Undo; adapterFor() is that store's restore adapter (lib/settings-journal) and moves the file back
 *   expire / schedule     an hourly timer deletes the files that have been in 'removed' longer than removedKeepDays (a setting, 7)
 *   fitFor                `add` of a model file larger than the free graphics memory: '--fit on' when this install's llama-server
 *                         supports it (found out by running `<llama-server> --help` once, cached), else nothing
 *   specs / jobFinished   the fetch's persisted pending record (data/model-fetch/<token>.json: the download spec plus what to register)
 *                         and the hook lib/jobs calls when any job ends: a finished fetch job with a record is registered through the
 *                         same journaled write as `add`
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const STORE = 'modelfiles';
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MODEL_EXT_RE = /\.(gguf|ninfer)$/i;
const LIST_MAX = 500;
const bytesText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);
const inside = (p, dir) => { const rel = path.relative(dir, p); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
const lm = () => require('./local-models').getLocalModels();

/** The models folder, the 'removed' folder beside it and the days a removed file is kept. s: the local-models state. */
function foldersOf(s) {
  const root = path.resolve(s.modelsFolder);
  const removed = path.join(path.dirname(root), 'removed');
  const bad = removed === root || inside(root, removed) || inside(removed, root) ? 'the removed folder would overlap the models folder: choose another models folder' : null;
  return { root, removed, keepDays: s.removedKeepDays, problem: bad };
}
const folders = (state) => foldersOf(state || lm().state());

function walk(dir, { max = 4000, depth = 6 } = {}) {
  const out = [];
  const go = (d, n) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= max) return;
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (n < depth) go(p, n + 1); continue; }
      if (!e.isFile()) continue;
      let st; try { st = fs.statSync(p); } catch { continue; }
      out.push({ abs: p, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  go(dir, 0);
  return out.map((f) => ({ ...f, rel: path.relative(dir, f.abs) }));
}

const shardRe = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
/** abs path -> id of the local model that uses it (a model file, its projector, its draft model, and every part of a split file). */
function usageMap(models) {
  const used = new Map();
  const add = (p, id) => {
    if (!p || !path.isAbsolute(p)) return;
    const abs = path.resolve(p);
    if (!used.has(abs)) used.set(abs, id);
    const m = shardRe.exec(path.basename(abs));
    if (m) {
      const n = parseInt(m[3], 10);
      for (let i = 1; i <= n && i <= 999; i++) {
        const part = path.join(path.dirname(abs), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`);
        if (!used.has(part)) used.set(part, id);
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
  const all = walk(f.root).sort((a, b) => a.rel.localeCompare(b.rel));
  const files = all.slice(0, LIST_MAX).map((x) => ({
    name: x.rel, size: x.size, sizeText: bytesText(x.size),
    usedBy: used.get(path.resolve(x.abs)) || 'not used',
    ...(x.rel.endsWith('.part') ? { partial: true } : {}),
  }));
  return { folder: f.root, removedFolder: f.removed, keepDays: f.keepDays, freeBytes: free, files, more: Math.max(0, all.length - files.length) };
}

/** Where a name (relative to the models folder) is, or { error }. */
function locate(state, models, name) {
  const f = foldersOf(state);
  const rel = String(name || '').trim();
  if (!rel) return { error: 'Which file? Use files to see the names.' };
  if (CONTROL_RE.test(rel)) return { error: 'The file name holds a control character, which is not allowed.' };
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return { error: 'Give the file name as files shows it (relative to the models folder).' };
  if (f.problem) return { error: `Not removed: ${f.problem}.` };
  const abs = path.join(f.root, rel);
  let st; try { st = fs.lstatSync(abs); } catch { return { error: `Not removed: there is no file called ${rel} in the models folder. Use files to see the names.` }; }
  if (!st.isFile()) return { error: `Not removed: ${rel} is not a plain file.` };
  const used = usageMap(models).get(abs);
  if (used) return { error: `Not removed: ${rel} is used by the local model ${used}. Remove or change that model first.` };
  return { abs, rel, size: st.size, mtimeMs: st.mtimeMs, ...f };
}

/** The journal's value for a file: where it is. */
const placeOf = (root, name) => ({ root, name, where: 'models' });
function removedName(removedDir, rel) {
  let cand = rel;
  for (let i = 0; fs.existsSync(path.join(removedDir, cand)); i++) cand = `${rel}.${Date.now().toString(36)}${i ? `-${i}` : ''}`;
  return cand;
}
function moveFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); }
  catch (e) { throw new Error(e.code === 'EXDEV' ? 'the removed folder is on another disk than the models folder, so the file cannot be moved there' : e.message); }
}

/**
 * remove_file after Confirm: the file moves into 'removed' (kept removedKeepDays), journaled with a restore. actor: the journal actor.
 * Resolves { ok, ids, history } or { error }.
 */
async function moveToRemoved(name, { state, models, journal, actor, why = null, now = Date.now }) {
  const loc = locate(state, models, name);
  if (loc.error) return { error: loc.error };
  const movedAs = removedName(loc.removed, loc.rel);
  const key = `${STORE}.${loc.rel}`;
  const before = placeOf(loc.root, loc.rel);
  const after = { root: loc.root, name: loc.rel, where: 'removed', movedAs, mtimeMs: Math.round(loc.mtimeMs) };
  const col = await journal.withActorCollect(actor, async () => {
    let entries;
    try { entries = journal.recordChange(STORE, [{ key, before, after }], { actor, why, pending: true }); }
    catch (e) { return { error: `Not removed: the change journal could not be written (${e.message}).` }; }
    try {
      moveFile(loc.abs, path.join(loc.removed, movedAs));
      const t = new Date(now()); fs.utimesSync(path.join(loc.removed, movedAs), t, t);   // the file's time in 'removed' is the day it was removed
    } catch (e) { try { journal.recordFailure(entries); } catch { /* best effort */ } return { error: `Not removed: ${e.message}.` }; }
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
  const okRel = (s) => typeof s === 'string' && s && !path.isAbsolute(s) && !CONTROL_RE.test(s) && !s.split(/[\\/]/).includes('..');
  if (!a || !b || a.where !== 'removed' || b.where !== 'models' || !path.isAbsolute(String(a.root || '')) || !okRel(a.name) || !okRel(a.movedAs)) return null;
  const from = path.join(a.root, a.name);                                       // where it was
  const to = path.join(path.dirname(a.root), 'removed', a.movedAs);             // where it is now
  return {
    read: () => {
      const here = fs.existsSync(from), there = fs.existsSync(to);
      if (there && !here) return a;
      if (here && !there) return b;
      return undefined;
    },
    write: (v) => {
      if (!v || v.where !== 'models') return { ok: false, error: 'The saved record does not match this file.' };
      if (fs.existsSync(from)) return { ok: false, error: 'A file with that name is in the models folder again, so the removed one was left where it is.' };
      if (!fs.existsSync(to)) return { ok: false, error: 'The removed file is gone (it was deleted after its days in the removed folder).' };
      const entries = j.recordChange(STORE, [{ key: e.key, before: a, after: b }], { pending: true });
      try {
        moveFile(to, from);
        if (Number(a.mtimeMs) > 0) { const t = new Date(Number(a.mtimeMs)); fs.utimesSync(from, t, t); }
      } catch (err) { try { j.recordFailure(entries); } catch { /* best effort */ } throw err; }
      j.commit(entries);
      return { ok: true };
    },
  };
}
/** A journal value in a few words (the strip and the pages). */
const summaryOf = (v) => (v && v.where === 'removed' ? 'moved to the removed folder' : 'in the models folder');

/** Deletes the files that have been in 'removed' longer than the keep days. Only ever inside that folder. Returns the deleted names. */
function expire({ state, now = Date.now, log = () => {} } = {}) {
  const s = state || lm().state();
  const f = foldersOf(s);
  const out = [];
  if (f.problem || path.basename(f.removed) !== 'removed') return out;
  const limit = Math.max(1, Number(f.keepDays) || 7) * DAY;
  const t = now();
  for (const x of walk(f.removed)) {
    if (!inside(x.abs, f.removed)) continue;
    if (t - x.mtimeMs <= limit) continue;
    try { fs.unlinkSync(x.abs); out.push(x.rel); log(`[model-files] deleted ${x.rel} from removed (kept ${f.keepDays} days)`); } catch { /* retried next hour */ }
  }
  // empty folders left behind (never the removed folder itself)
  const dirs = [];
  const collect = (d) => { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of ents) if (e.isDirectory() && !e.isSymbolicLink()) { const p = path.join(d, e.name); collect(p); dirs.push(p); } };
  collect(f.removed);
  for (const d of dirs) { try { fs.rmdirSync(d); } catch { /* not empty */ } }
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
/** Free graphics memory in bytes (all NVIDIA GPUs together), or null when there is no nvidia-smi or it does not answer in 5 s. */
function freeGpuBytes({ run = null } = {}) {
  try {
    const out = run ? String(run()) : execFileSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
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
    const free = deps.freeGpu ? deps.freeGpu() : freeGpuBytes();
    if (free == null) return null;                                   // no nvidia-smi: the check is skipped
    const size = modelBytes(rec.path);
    if (!(size > free)) return null;
    const bin = deps.llamaServer ? deps.llamaServer() : (lm().detect().llamaServer || {}).path;
    if (!(deps.fit ? deps.fit(bin) : fitSupported(bin))) return null;
    return { args: '--fit on', note: `The model file (${bytesText(size)}) is larger than the free graphics memory (${bytesText(free)}), so "--fit on" is set in the extra arguments: llama.cpp then fits the model into the memory it has.` };
  } catch { return null; }
}

// ── The fetch's pending record and the job-end hook ──────────────────────────────────────────────────
const specDirOf = (dataDir) => path.join(dataDir, 'model-fetch');
/** Writes the pending record (the download spec plus { register }) before the job starts; returns its file. */
function writeSpec(dataDir, spec) {
  const dir = specDirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${crypto.randomBytes(8).toString('hex')}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(spec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}
/** The pending record a job's command names (only inside <dataDir>/model-fetch), or null. */
function specFileOf(command, dataDir) {
  const m = /model-fetch\.js'?\s+'?([^'\s]+\.json)/.exec(String(command || ''));
  if (!m) return null;
  const file = path.resolve(m[1]);
  return inside(file, path.resolve(specDirOf(dataDir))) && path.dirname(file) === path.resolve(specDirOf(dataDir)) ? file : null;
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
 * Called by lib/jobs when ANY job ends (j: the job record; dataDir: the runner's data folder). A job whose command runs
 * lib/model-fetch.js on a pending record of this install: the record is read and deleted; a finished job (exit 0) whose record names
 * an id is registered as the owner confirmed on the fetch card (the same journaled write as `add`, who: the lead). Never throws.
 * Returns a sentence for the job's notice ('' for any other job).
 */
function jobFinished(j, { dataDir, models = null, journal = null, emit = null, rediscover = null, fit = {} } = {}) {
  let file = null;
  try {
    file = specFileOf(j && j.command, dataDir);
    if (!file) return '';
    let spec; try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return ''; }
    try { fs.unlinkSync(file); } catch { /* gone already */ }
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
  STORE, foldersOf, folders, listFiles, locate, usageMap, moveToRemoved, adapterFor, summaryOf, expire, schedule, stop,
  fitSupported, freeGpuBytes, modelBytes, fitFor, specDirOf, writeSpec, specFileOf, entryFromSpec, jobFinished, bytesText, MODEL_EXT_RE,
};
