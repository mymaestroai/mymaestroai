'use strict';
/**
 * engine-update.js — the lead's local_model action engine_update: moves the local engine (llama.cpp's llama-server) to the newest release.
 *
 * Two parts in one file (the pattern of lib/model-fetch.js):
 *   - the hub side: what the tool needs before its card (the running build, the newest release and its commit, the expected build time),
 *     the pending record bound to the runner's job id, the hook lib/jobs calls when a job ends (jobFinished), the wait for idle and the
 *     switch (a journaled write of the llama-server path: store 'localengine'), the Undo adapter and the old-build cleanup;
 *   - the build script itself (node lib/engine-update.js <spec.json>), run as a background job: fetches ONLY the release's tag into a new
 *     folder <local-models dir>/llama.cpp-bNNNNN, checks the commit against the one the card showed, builds with the page's own flags,
 *     and smoke-tests the new llama-server with every enabled llama.cpp model (its own arguments, -ngl 0 -c 512, a free port, /health).
 *     It prints plain progress lines (the job's status line in Tasks) and an 'ETA: HH:MM' line. It never switches anything.
 *
 * State (under <data>/engine-update): <token>.json (the spec, 0600, read by the script), job-<id>.json (the pending record, bound to the
 * runner's job id after run() returned it), ready.json (a built and tested engine: status 'waiting' while the hub waits for idle, 'ready'
 * when it was not switched), manifest.json (the build folders this hub made: only these are ever deleted).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const REPO = 'ggml-org/llama.cpp';
const API_BASE = 'https://api.github.com';
const GIT_URL = 'https://github.com/ggml-org/llama.cpp';
const USER_AGENT = 'engine-update/1.0';
const MIN_FREE_BYTES = 4 * 1024 * 1024 * 1024;   // free space the local-models folder needs before an update starts
const IDLE_CHECK_MS = 30 * 1000;                 // how often the switch looks for "no local request in flight"
const IDLE_MAX_MS = 60 * 60 * 1000;              // and for how long
const HEALTH_MAX_MS = 10 * 60 * 1000;            // per model in the smoke test: until /health answers ok
const STALE_MS = 4 * 60 * 60 * 1000;             // a pending record older than this (job limit 3 h) is not a live update
const JOB_TIMEOUT_MINUTES = 180;
const STORE = 'localengine';
const KEY = 'localengine.llamaServer';
const WHY = 'Updated after the owner confirmed the local engine update on a card';
const NOT_SWITCHED = 'The new engine is built and tested; it was not switched because local models stayed busy. Ask again to switch.';
const TAG_RE = /^b\d{1,8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FOLDER_RE = /^llama\.cpp-b(\d{1,8})$/;
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const isFile = (p) => { try { return typeof p === 'string' && p !== '' && fs.statSync(p).isFile(); } catch { return false; } };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const stateDirOf = (dataDir) => path.join(dataDir, 'engine-update');
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// ── Before the card ───────────────────────────────────────────────────────────────────────────────────
/** The running build: `<bin> --version` (10 s limit) -> { number, commit, text }; { none: true, text: 'none' } with no llama-server. */
function runningBuild(bin, { run = null } = {}) {
  if (!bin) return { none: true, text: 'none' };
  let out = '';
  try {
    if (run) out = String(run(bin));
    else {
      const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000, env: { ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') } });
      out = `${r.stdout || ''}\n${r.stderr || ''}`;
    }
  } catch { out = ''; }
  const m = /version:\s*(\d+)\s*\(([0-9a-f]{4,40})\)/i.exec(out);
  if (!m) return { unknown: true, text: 'unknown (llama-server did not report a build number)' };
  return { number: Number(m[1]), commit: m[2].toLowerCase(), text: `b${m[1]} (commit ${m[2].toLowerCase()})` };
}

function getJson(url, { allowHttp = false, timeout = 20000, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error(`not a web address: ${url}`)); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return reject(new Error('only https is used'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'user-agent': USER_AGENT, accept: 'application/vnd.github+json' }, timeout }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= 3) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u).toString(); } catch { return reject(new Error('a redirect to nowhere')); }
        return resolve(getJson(next, { allowHttp, timeout, redirects: redirects + 1 }));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        const limited = res.statusCode === 429 || (res.statusCode === 403 && String(res.headers['x-ratelimit-remaining'] || '') === '0');
        return reject(new Error(limited ? 'GitHub says too many requests were made from this address; try again later' : `GitHub answered HTTP ${res.statusCode}`));
      }
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > 5 * 1024 * 1024) { res.destroy(new Error('the answer is too large')); return; } chunks.push(c); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('the answer could not be read')); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the request timed out')));
    req.on('error', reject);
  });
}
/**
 * The newest release of llama.cpp, unauthenticated: GET <base>/repos/ggml-org/llama.cpp/releases/latest -> tag_name (bNNNNN), then
 * git/ref/tags/<tag> -> object, and for an annotated tag (object.type 'tag') git/tags/<sha> -> the commit. Resolves { tag, number, commit }
 * (commit = the 40-hex sha); throws a plain Error.
 */
async function latestRelease({ base = API_BASE, allowHttp = false } = {}) {
  const root = String(base).replace(/\/+$/, '');
  const opts = { allowHttp };
  try {
    const rel = await getJson(`${root}/repos/${REPO}/releases/latest`, opts);
    const tag = String(rel && rel.tag_name || '');
    if (!TAG_RE.test(tag)) throw new Error(`the newest release is called "${tag.slice(0, 40)}", not a build tag like b1234`);
    const ref = await getJson(`${root}/repos/${REPO}/git/ref/tags/${tag}`, opts);
    let obj = ref && ref.object;
    for (let i = 0; i < 4 && obj && obj.type === 'tag'; i++) {
      if (!SHA_RE.test(String(obj.sha || ''))) break;
      const t = await getJson(`${root}/repos/${REPO}/git/tags/${obj.sha}`, opts);
      obj = t && t.object;
    }
    const commit = String(obj && obj.sha || '').toLowerCase();
    if (!obj || obj.type !== 'commit' || !SHA_RE.test(commit)) throw new Error(`the tag ${tag} does not lead to a commit`);
    return { tag, number: Number(tag.slice(1)), commit };
  } catch (e) {
    throw new Error(`Could not read the newest llama.cpp release from GitHub: ${e.message}.`);
  }
}

/** The expected build time in words: the last finished update job's own time, else the standard range. jobs: [{ name, status, startedAt, endedAt }]. */
function expectedTime(jobs, cuda) {
  const done = (Array.isArray(jobs) ? jobs : []).filter((j) => j && /^update local engine /.test(String(j.name || '')) && j.status === 'finished' && j.startedAt && j.endedAt)
    .map((j) => ({ ms: Date.parse(j.endedAt) - Date.parse(j.startedAt), at: Date.parse(j.endedAt) })).filter((x) => x.ms > 0)
    .sort((a, b) => b.at - a.at);
  if (done.length) {
    const min = Math.max(1, Math.round(done[0].ms / 60000));
    return { ms: done[0].ms, text: `about ${min} minute${min === 1 ? '' : 's'} (the last engine update took that long)` };
  }
  return cuda ? { ms: 30 * 60000, text: 'about 20 to 40 minutes' } : { ms: 15 * 60000, text: 'about 10 to 20 minutes' };
}

// ── The manifest of the build folders this hub made ───────────────────────────────────────────────────
/** [{ dir, tag, number, at }]: only plain entries (an absolute path whose last part is llama.cpp-bNNNNN). */
function readManifest(dataDir) {
  const m = readJson(path.join(stateDirOf(dataDir), 'manifest.json'));
  return (Array.isArray(m && m.items) ? m.items : []).filter((x) => x && typeof x.dir === 'string' && path.isAbsolute(x.dir) && FOLDER_RE.test(path.basename(x.dir)))
    .map((x) => ({ dir: x.dir, tag: path.basename(x.dir).slice('llama.cpp-'.length), number: Number(FOLDER_RE.exec(path.basename(x.dir))[1]), at: Number(x.at) || 0 }));
}
function writeManifest(dataDir, items) { writeJson(path.join(stateDirOf(dataDir), 'manifest.json'), { version: 1, items }); }
function addToManifest(dataDir, dir) {
  const items = readManifest(dataDir).filter((x) => x.dir !== dir);
  items.push({ dir, tag: path.basename(dir).slice('llama.cpp-'.length), number: Number(FOLDER_RE.exec(path.basename(dir))[1]), at: Date.now() });
  writeManifest(dataDir, items);
}

// ── Pending record, ready record ──────────────────────────────────────────────────────────────────────
/** Writes the spec the script reads (a random token as its name) before the job starts; returns its file. */
function writeSpec(dataDir, spec) { return writeJson(path.join(stateDirOf(dataDir), `${crypto.randomBytes(8).toString('hex')}.json`), spec); }
const pendingFileOf = (dataDir, jobId) => (JOB_ID_RE.test(String(jobId == null ? '' : jobId)) ? path.join(stateDirOf(dataDir), `job-${jobId}.json`) : null);
/** Binds the pending record to the runner's job id: written AFTER run() returned the id; the end hook finds it by that id only. */
function bindJob(dataDir, jobId, spec, specFile) {
  const file = pendingFileOf(dataDir, jobId);
  if (!file) throw new Error('the job has no usable id');
  return writeJson(file, { ...spec, jobId: String(jobId), specFile: specFile ? path.basename(specFile) : null });
}
const readyFile = (dataDir) => path.join(stateDirOf(dataDir), 'ready.json');
const readReady = (dataDir) => { const r = readJson(readyFile(dataDir)); return r && typeof r === 'object' && TAG_RE.test(String(r.tag || '')) ? r : null; };
const writeReady = (dataDir, r) => writeJson(readyFile(dataDir), r);
function clearReady(dataDir) { try { fs.unlinkSync(readyFile(dataDir)); } catch { /* none */ } }
const active = new Map();   // dataDir -> the promise of the wait-for-idle and switch in progress (one at a time)
/**
 * An update that is already going: { tag, state: 'building' | 'switching' } or null. Building: a pending record bound to a job (younger than
 * STALE_MS); switching: a built engine the hub is waiting to switch (this process, or ready.json says 'waiting' and it is recent).
 */
function pendingUpdate(dataDir, now = Date.now()) {
  try {
    const dir = stateDirOf(dataDir);
    for (const f of fs.readdirSync(dir)) {
      if (!/^job-[A-Za-z0-9_-]+\.json$/.test(f)) continue;
      const r = readJson(path.join(dir, f));
      if (r && TAG_RE.test(String(r.tag || '')) && now - (Date.parse(r.startedAt) || 0) < STALE_MS) return { tag: r.tag, state: 'building' };
    }
  } catch { /* no folder */ }
  const ready = readReady(dataDir);
  if (ready && ready.status === 'waiting' && (active.has(dataDir) || now - (Number(ready.since) || 0) < IDLE_MAX_MS + 10 * 60 * 1000)) return { tag: ready.tag, state: 'switching' };
  return null;
}
/** Resolves when the wait-for-idle and switch of this data folder is over (tests, and callers that want the outcome). */
function whenSettled(dataDir) { return active.get(dataDir) || Promise.resolve(null); }

// ── Wait for idle, switch, clean up ───────────────────────────────────────────────────────────────────
/** Resolves true when count() is 0: checked at once, then every checkMs for up to maxMs. */
async function whenIdle({ count, checkMs = IDLE_CHECK_MS, maxMs = IDLE_MAX_MS, sleep = sleepMs } = {}) {
  const checks = Math.max(0, Math.floor(maxMs / checkMs));
  for (let i = 0; i <= checks; i++) {
    if (count() === 0) return true;
    if (i < checks) await sleep(checkMs);
  }
  return false;
}
/** A job's note gets a sentence added later (the end hook has already answered; the Tasks view shows the job's note). */
function noteOnJob(jobId, text) {
  try {
    const jr = require('./jobs').peekJobRunner();
    const j = jr && jr.jobs && typeof jr.jobs.get === 'function' ? jr.jobs.get(jobId) : null;
    if (!j) return;
    j.note = (j.note ? `${j.note} ` : '') + text;
    if (typeof jr._save === 'function') jr._save();
  } catch { /* the Tasks view lacks the sentence */ }
}
/** The build folder a llama-server path belongs to (<dir>/build/bin/llama-server), or null. */
function folderOfBin(bin) {
  const parts = String(bin || '').split(path.sep);
  return parts.length > 3 && parts.slice(-3).join('/') === 'build/bin/llama-server' ? parts.slice(0, -3).join(path.sep) || null : null;
}
/**
 * Deletes the hub-made build folders older than the previous one, and only those: listed in the manifest, a direct child of the local-models
 * folder named llama.cpp-bNNNNN, not a link, never the new build, the previous build, the one in use or the one waiting to be switched.
 * Returns the deleted folders.
 */
function cleanupOld({ dataDir, lm, newDir, previousBin, log = () => {} }) {
  const out = [];
  try {
    const root = lm.files.dir;
    const items = readManifest(dataDir);
    const prevDir = folderOfBin(previousBin);
    const newItem = items.find((x) => x.dir === newDir);
    const prevItem = items.find((x) => x.dir === prevDir);
    const limit = prevItem ? prevItem.number : (newItem ? newItem.number : 0);
    const inUse = String(lm.state().llamaServer || '');
    const ready = readReady(dataDir);
    const keep = [];
    for (const it of items) {
      const protectedDir = it.dir === newDir || it.dir === prevDir || (ready && ready.dir === it.dir) || (inUse && inUse.startsWith(`${it.dir}${path.sep}`));
      if (protectedDir || it.number >= limit) { keep.push(it); continue; }
      const st = lstatOf(it.dir);
      if (!st) continue;                                                             // already gone: dropped from the manifest
      if (st.isSymbolicLink() || !st.isDirectory() || path.dirname(it.dir) !== root || !FOLDER_RE.test(path.basename(it.dir))) { keep.push(it); log(`[engine-update] ${it.dir} left alone (not a plain build folder)`); continue; }
      try { fs.rmSync(it.dir, { recursive: true, force: true }); out.push(it.dir); log(`[engine-update] deleted the old build ${it.dir}`); } catch (e) { keep.push(it); log(`[engine-update] could not delete ${it.dir}: ${e.message}`); }
    }
    if (keep.length !== items.length) writeManifest(dataDir, keep);
  } catch (e) { log(`[engine-update] cleanup failed: ${e.message}`); }
  return out;
}
/**
 * The switch: llamaServer in the local-models state becomes the new build's llama-server, as one journaled write (store 'localengine',
 * key 'localengine.llamaServer', before / after the path, as the lead, the confirming owner as the user), then the proxy's config is
 * rewritten (apply: models load the new engine on their next request) and the old builds are cleaned up. Resolves { ok, ids, restorable } or { error }.
 */
async function switchNow({ dataDir, lm, journal = null, ready, emit = null, log = () => {} }) {
  const bin = ready.bin;
  if (!isFile(bin)) return { error: `the new llama-server (${bin}) is not there any more` };
  const j = journal || require('./settings-journal');
  const cur = String(lm.state().llamaServer || '');
  const before = cur || String((lm.detect().llamaServer || {}).path || '');
  if (cur === bin) return { ok: true, already: true, ids: [], restorable: true };
  const actor = { kind: 'lead', agent: ready.agent, user: ready.user, why: WHY };
  let ids = [], history = true;
  const withActor = typeof j.withActor === 'function' ? j.withActor : require('./settings-journal').withActor;   // a journal of another folder (forDir) has no scope of its own
  const res = withActor(actor, () => {
    let entries;
    try { entries = j.recordChange(STORE, [{ key: KEY, before, after: bin }], { actor, why: WHY, pending: true }); }
    catch (e) { return { error: `the change journal could not be written (${e.message})` }; }
    try { lm.update({ llamaServer: bin }); }
    catch (e) { try { j.recordFailure(entries); } catch { /* best effort */ } return { error: e.message }; }
    history = j.commit(entries) !== false;
    ids = history ? entries.map((e) => e.id) : [];
    return { ok: true, restorable: entries.every((e) => e.restorable !== false) };
  });
  if (res.error) return { error: res.error };
  try { await lm.apply(); } catch (e) { log(`[engine-update] switched, but the proxy config was not rewritten: ${e.message}`); }
  if (ids.length) { try { (emit || ((x) => require('./hub-events').events.publish('settings_changed', { agent: actor.agent, ids: x })))(ids); } catch { /* the journal has it */ } }
  cleanupOld({ dataDir, lm, newDir: ready.dir, previousBin: before, log });
  return { ok: true, ids, restorable: res.restorable && history };
}
/**
 * After a built and tested engine: waits until no local request is in flight (every 30 s, up to 60 minutes), then switches. Not idle in time:
 * ready.json says 'ready' and the job's note says so. One at a time per data folder. Resolves { switched, ... }.
 * o: { dataDir, lm, journal, count, checkMs, maxMs, sleep, emit, onNote(text), log }.
 */
function waitAndSwitch(o) {
  const dataDir = o.dataDir;
  if (active.has(dataDir)) return active.get(dataDir);
  const p = (async () => {
    const ready = readReady(dataDir);
    if (!ready) return { switched: false, error: 'nothing is waiting to be switched' };
    const lm = o.lm || require('./local-models').getLocalModels();
    const count = o.count || (() => require('./local-inflight').count());
    const note = o.onNote || ((t) => noteOnJob(ready.jobId, t));
    const idle = await whenIdle({ count, checkMs: o.checkMs, maxMs: o.maxMs, sleep: o.sleep });
    if (!idle) {
      writeReady(dataDir, { ...ready, status: 'ready' });
      note(NOT_SWITCHED);
      return { switched: false, busy: true };
    }
    const r = await switchNow({ dataDir, lm, journal: o.journal, ready, emit: o.emit, log: o.log });
    if (r.error) { writeReady(dataDir, { ...ready, status: 'ready' }); note(`The new engine is built and tested but could not be switched: ${r.error}.`); return { switched: false, error: r.error }; }
    clearReady(dataDir);
    note(`The local engine is now ${ready.tag}.${r.ids && r.ids.length && r.restorable ? ' The chat strip has Undo for it.' : ' It has no Undo in the chat.'}`);
    return { switched: true, ...r };
  })().catch((e) => ({ switched: false, error: e.message })).finally(() => { active.delete(dataDir); });
  active.set(dataDir, p);
  return p;
}
/** After a hub restart: an engine that was waiting to be switched is waited for again (the 60 minutes start over). */
function resume(o = {}) {
  try {
    const dataDir = o.dataDir || (() => { const jr = require('./jobs').peekJobRunner(); return (jr && jr.dataDir) || path.join(__dirname, '..', 'data'); })();
    const ready = readReady(dataDir);
    if (ready && ready.status === 'waiting' && !active.has(dataDir)) return waitAndSwitch({ ...o, dataDir });
  } catch { /* nothing to resume */ }
  return null;
}

/**
 * Called by lib/jobs when ANY job ends (j: the job record). The pending record is looked up by j.id only and claimed once by renaming it
 * (a second call, after a hub restart, does nothing). A finished job (exit 0) leaves a built and tested engine: ready.json is written
 * ('waiting') and the wait for idle starts in the background; the sentence returned goes into the job's notice. Never throws.
 * o: { dataDir, ...waitAndSwitch's options }. Returns a sentence ('' for any other job).
 */
function jobFinished(j, o = {}) {
  try {
    const dataDir = o.dataDir;
    const file = pendingFileOf(dataDir, j && j.id);
    if (!file) return '';
    const claimed = `${file}.claimed`;
    try { fs.renameSync(file, claimed); } catch { return ''; }
    const spec = readJson(claimed);
    try { fs.unlinkSync(claimed); } catch { /* gone */ }
    if (spec && typeof spec.specFile === 'string' && /^[0-9a-f]{16}\.json$/.test(spec.specFile)) { try { fs.unlinkSync(path.join(stateDirOf(dataDir), spec.specFile)); } catch { /* gone */ } }
    if (!spec || !TAG_RE.test(String(spec.tag || ''))) return '';
    if (j.status !== 'finished' || j.exitCode !== 0) return `The engine update to ${spec.tag} did not finish, so nothing was switched: the running engine is unchanged.`;
    const bin = path.join(spec.dir, 'build', 'bin', 'llama-server');
    if (!isFile(bin)) return `The engine update to ${spec.tag} finished but ${bin} is not there, so nothing was switched.`;
    writeReady(dataDir, { tag: spec.tag, number: spec.number, commit: spec.commit, dir: spec.dir, bin, status: 'waiting', since: Date.now(), jobId: String(j.id), agent: spec.agent, user: spec.user });
    waitAndSwitch({ ...o, dataDir });
    return `The new engine ${spec.tag} is built and tested. It is switched on when no local model request is running (checked every 30 seconds for up to 60 minutes).`;
  } catch (e) {
    return `The engine update could not be finished: ${e.message}.`;
  }
}

// ── Journal: the 'localengine' store ──────────────────────────────────────────────────────────────────
/** A journal value in a few words (the strip and the pages). */
function summaryOf(v) {
  const p = String(v == null ? '' : v);
  const m = /llama\.cpp-(b\d+)[\\/]/.exec(p);
  if (m) return `build ${m[1]}`;
  if (!p) return 'not set';
  return /[\\/]llama\.cpp[\\/]build[\\/]/.test(p) ? 'the build made by the Build button' : 'another llama-server';
}
/**
 * The restore adapter of store 'localengine' for lib/settings-journal (e: the journal entry; j: { recordChange, commit, recordFailure };
 * lm: the local-models instance of this journal's data folder). Undo sets llamaServer back to the previous path when that file still exists.
 */
function adapterFor(e, j, lm) {
  const a = e.after, b = e.before;
  if (e.key !== KEY || typeof a !== 'string' || !a || typeof b !== 'string' || (b && !path.isAbsolute(b))) return null;
  return {
    read: () => String(lm.state().llamaServer || ''),
    write: (v) => {
      if (typeof v !== 'string' || (v && !path.isAbsolute(v))) return { ok: false, error: 'The saved record does not match the engine path.' };
      if (v && !isFile(v)) return { ok: false, error: 'The previous engine is gone (its folder was deleted), so the engine was left as it is.' };
      const entries = j.recordChange(STORE, [{ key: e.key, before: a, after: v }], { pending: true });
      try { lm.update({ llamaServer: v }); }
      catch (err) { try { j.recordFailure(entries); } catch { /* best effort */ } throw err; }
      j.commit(entries);
      let applied; try { applied = lm.apply(); } catch (err) { applied = Promise.reject(err); }
      Promise.resolve(applied).catch((err) => console.warn(`[engine-update] engine put back, but the proxy config was not rewritten: ${err.message}`));
      return { ok: true };
    },
  };
}

// ── The build script ──────────────────────────────────────────────────────────────────────────────────
const etaText = (ms) => { const d = new Date(Date.now() + ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const tail = (lines, n = 12) => lines.slice(-n).join('\n');
const buildEnv = (bin, extra = {}) => ({ ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'), ...extra });
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function healthOk(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  await Promise.race([gone, sleepMs(5000)]);
  if (child.exitCode === null && !child.signalCode) { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } await Promise.race([gone, sleepMs(2000)]); }
}
/** Starts the new llama-server with a model entry's own arguments (but -ngl 0 -c 512, a free port) and waits for /health: resolves when it answers ok. */
async function smokeModel({ lm, m, bin, healthMs = HEALTH_MAX_MS, pollMs = 1000, log }) {
  const port = await freePort();
  const cmd = lm.llamaCmdFor(m, bin, { port, ngl: 0, ctx: 512 });
  const env = buildEnv(bin);
  for (const line of Array.isArray(m.env) ? m.env : []) { const i = String(line).indexOf('='); if (i > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i))) env[line.slice(0, i)] = line.slice(i + 1); }
  const lines = [];
  const keep = (d) => { for (const l of String(d).split('\n')) if (l.trim()) { lines.push(l.trim().slice(0, 300)); if (lines.length > 40) lines.shift(); } };
  log(`Testing ${m.id} with the new engine (no GPU, context 512, port ${port})`);
  const child = spawn('sh', ['-c', `exec ${cmd}`], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  let exited = null;
  child.on('exit', (code, sig) => { exited = sig ? `signal ${sig}` : `exit code ${code}`; });
  child.on('error', (e) => { exited = `could not start (${e.message})`; });
  try {
    const end = Date.now() + healthMs;
    while (Date.now() < end) {
      if (exited) throw new Error(`the new llama-server stopped (${exited})`);
      if (await healthOk(port)) { log(`${m.id}: the new engine answers /health`); return; }
      await sleepMs(pollMs);
    }
    throw new Error(`/health did not answer ok within ${healthMs >= 120000 ? `${Math.round(healthMs / 60000)} minutes` : `${Math.round(healthMs / 1000)} seconds`}`);
  } catch (e) {
    e.lastLines = tail(lines);
    throw e;
  } finally {
    await stopChild(child);
  }
}
/** Runs the whole update. spec: see lib/local-model-tool engineUpdate. Throws a plain Error (the script prints it and exits 1). */
async function runUpdate(spec, { log = (l) => console.log(l) } = {}) {
  const { tag, number, commit } = spec;
  if (!TAG_RE.test(String(tag)) || !SHA_RE.test(String(commit))) throw new Error('the spec has no release tag or commit');
  const dir = path.resolve(String(spec.dir || ''));
  const root = path.resolve(String(spec.root || ''));
  if (path.dirname(dir) !== root || dir !== path.join(root, `llama.cpp-${tag}`)) throw new Error('the build folder is not llama.cpp-<tag> inside the local-models folder');
  if (lstatOf(dir)) throw new Error(`${dir} is already there (a link, a file or a folder): it is not touched. Remove it first.`);
  log(`Updating the local engine to ${tag} (commit ${commit.slice(0, 12)})`);
  log(`ETA: ${etaText(Number(spec.expectMs) || 20 * 60000)}`);
  const git = (args, label) => {
    const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 16 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw new Error(`${label} failed: ${String((r.stderr || (r.error && r.error.message) || '')).trim().split('\n').slice(-3).join(' ')}`);
    return String(r.stdout || '').trim();
  };
  fs.mkdirSync(root, { recursive: true });
  log(`Fetching ${tag} only, into ${dir}`);
  git(['init', dir], 'git init');
  addToManifest(spec.dataDir, dir);
  git(['-C', dir, 'fetch', '--depth', '1', spec.gitUrl || GIT_URL, `refs/tags/${tag}`], 'git fetch');
  git(['-C', dir, 'checkout', '--detach', 'FETCH_HEAD'], 'git checkout');
  const got = git(['-C', dir, 'rev-parse', 'HEAD'], 'git rev-parse').toLowerCase();
  if (got !== commit) throw new Error(`the fetched commit ${got} is not the commit ${commit} the card showed for ${tag}: stopped, nothing was built or switched`);
  log(`The commit matches the card (${commit.slice(0, 12)})`);

  const b = spec.build || {};
  const script = ['set -e', b.env || 'true', ...(Array.isArray(b.steps) ? b.steps : [])].join('\n');
  log(`Building ${tag} (this takes a while)`);
  log(`ETA: ${etaText(Number(spec.expectMs) || 20 * 60000)}`);
  const code = await new Promise((resolve) => {
    const c = spawn('sh', ['-c', script], { stdio: ['ignore', 'inherit', 'inherit'] });
    c.on('error', () => resolve(1)); c.on('exit', (cd) => resolve(cd === null ? 1 : cd));
  });
  if (code !== 0) throw new Error(`the build failed (exit ${code}); the output above shows where`);
  const bin = path.join(dir, 'build', 'bin', 'llama-server');
  if (!isFile(bin)) throw new Error(`the build finished but ${bin} is not there`);

  const v = runningBuild(bin);
  if (v.number !== Number(number)) throw new Error(`the new llama-server reports ${v.text}, not ${tag}`);
  log(`The new llama-server reports ${v.text}`);
  const lm = require('./local-models').createLocalModels({ dataDir: spec.lmDataDir });
  const models = lm.state().models.filter((m) => m.engine === 'llama.cpp' && m.enabled !== false);
  if (!models.length) log('No enabled llama.cpp model to test with: the version check is the only test');
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    log(`Smoke test ${i + 1} of ${models.length}: ${m.id}`);
    try { await smokeModel({ lm, m, bin, healthMs: Number(spec.healthMs) || HEALTH_MAX_MS, pollMs: Number(spec.pollMs) || 1000, log }); }
    catch (e) { throw new Error(`the smoke test failed for the model ${m.id}: ${e.message}.${e.lastLines ? `\nLast lines of its output:\n${e.lastLines}` : ''}\nNothing was switched`); }
  }
  log(`Done: the engine ${tag} is built and tested in ${dir}. The hub switches to it when no local model request is running`);
  return { tag, dir, bin, tested: models.length };
}

if (require.main === module) {
  (async () => {
    const specFile = process.argv[2];
    let spec;
    try { spec = JSON.parse(fs.readFileSync(specFile, 'utf8')); } catch (e) { console.error(`engine-update: cannot read the spec ${specFile}: ${e.message}`); process.exit(2); }
    try { await runUpdate(spec); process.exit(0); }
    catch (e) { console.log(`engine-update FAILED: ${e.message}`); process.exit(1); }
  })();
}

module.exports = {
  REPO, API_BASE, GIT_URL, USER_AGENT, MIN_FREE_BYTES, IDLE_CHECK_MS, IDLE_MAX_MS, HEALTH_MAX_MS, JOB_TIMEOUT_MINUTES, STORE, KEY, NOT_SWITCHED, TAG_RE,
  runningBuild, latestRelease, expectedTime, readManifest, addToManifest, writeSpec, pendingFileOf, bindJob, readReady, writeReady, clearReady, pendingUpdate,
  whenSettled, whenIdle, folderOfBin, cleanupOld, switchNow, waitAndSwitch, resume, jobFinished, summaryOf, adapterFor, runUpdate, stateDirOf,
};
