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
 * when it was not switched), manifest.json (the build folders this hub made: only these are ever deleted; an item gets `tested` once its build passed every test).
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
// exactly llama.cpp-bNNNNN, or llama.cpp-bNNNNN-rN (N from 2 to 999: a rebuild of the same release), nothing else
const FOLDER_RE = /^llama\.cpp-b(\d{1,8})(?:-r([2-9]|[1-9]\d{1,2}))?$/;
/** { tag, number, rev } of a build folder's name (rev 1 = the first build of the release), or null. */
function folderInfo(name) {
  const m = FOLDER_RE.exec(String(name || ''));
  return m ? { tag: `b${m[1]}`, number: Number(m[1]), rev: m[2] ? Number(m[2]) : 1 } : null;
}
const folderNameOf = (tag, rev = 1) => `llama.cpp-${tag}${rev > 1 ? `-r${rev}` : ''}`;
/** The order of the builds: a later release first, then a later rebuild of the same release. */
const rankOf = (x) => x.number * 1000 + (x.rev || 1);
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const isFile = (p) => { try { return typeof p === 'string' && p !== '' && fs.statSync(p).isFile(); } catch { return false; } };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const stateDirOf = (dataDir) => path.join(dataDir, 'engine-update');
/** Writes a JSON file through a temp file and a rename; durable: true also fsyncs the temp file before the rename (and the folder after it). */
function writeJson(file, obj, { durable = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  if (durable) {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(obj, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
  if (durable) { try { const dfd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* the rename is done; the folder sync is best effort */ } }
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
  // newer builds: "version: 1.1.0-dev (build 12864, commit 2924a0e2)"; older ones: "version: 4567 (abc1234)"
  const m = /\bbuild\s+(\d+)(?:,\s*commit\s+([0-9a-f]{4,40}))?/i.exec(out) || /version:\s*(\d+)(?:\s*\(([0-9a-f]{4,40})\))?/i.exec(out);
  if (!m) return { unknown: true, text: 'unknown (llama-server did not report a build number)' };
  if (!m[2]) return { number: Number(m[1]), commit: null, text: `b${m[1]}` };
  return { number: Number(m[1]), commit: m[2].toLowerCase(), text: `b${m[1]} (commit ${m[2].toLowerCase()})` };
}

function getJson(url, { allowHttp = false, timeout = 20000, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error(`not a web address: ${url}`)); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return reject(new Error('only https is used'));
    const lib = u.protocol === 'https:' ? https : http;
    // `timeout` on the request is only an idle-socket timeout (an answer that trickles in one byte at a time never reaches it);
    // this deadline, started with the request, is the overall limit (cleared when the answer ends or fails)
    let deadline = null;
    const cancel = () => { if (deadline) { clearTimeout(deadline); deadline = null; } };
    const req = lib.get(u, { headers: { 'user-agent': USER_AGENT, accept: 'application/vnd.github+json' }, timeout }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= 3) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u).toString(); } catch { return reject(new Error('a redirect to nowhere')); }
        cancel();   // the new request has its own deadline
        return resolve(getJson(next, { allowHttp, timeout, redirects: redirects + 1 }));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        const limited = res.statusCode === 429 || (res.statusCode === 403 && String(res.headers['x-ratelimit-remaining'] || '') === '0');
        cancel();   // the answer is over (with an error): the deadline is no longer needed
        return reject(new Error(limited ? 'GitHub says too many requests were made from this address; try again later' : `GitHub answered HTTP ${res.statusCode}`));
      }
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > 5 * 1024 * 1024) { res.destroy(new Error('the answer is too large')); return; } chunks.push(c); });
      res.on('end', () => { cancel(); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('the answer could not be read')); } });
      res.on('error', (e) => { cancel(); reject(e); });
    });
    deadline = setTimeout(() => req.destroy(new Error('the request timed out')), timeout);
    req.on('timeout', () => req.destroy(new Error('the request timed out')));
    req.on('error', (e) => { cancel(); reject(e); });
  });
}
/**
 * The newest build release of llama.cpp, unauthenticated: GET <base>/repos/ggml-org/llama.cpp/releases?per_page=5 -> the non-draft release
 * with the highest build tag bNNNNN (by its number, never by string order: b10000 > b9999), then git/ref/tags/<tag> -> object, and for an
 * annotated tag (object.type 'tag') git/tags/<sha> -> the commit. Resolves { tag, number, commit } (commit = the 40-hex sha); throws a plain Error.
 * Why per_page=5: the releases list is newest first, and each release carries dozens of assets, so 30 per page was megabytes and timed out;
 * the newest few always include the newest build. Why not the tags endpoint: it sorts by name (reverse), so for llama.cpp the build tags
 * bNNNNN are not on its first page (v1.1.1, v1.0.0, ... come first; b9999 would sort above b12864).
 */
async function latestRelease({ base = API_BASE, allowHttp = false } = {}) {
  const root = String(base).replace(/\/+$/, '');
  const opts = { allowHttp };
  try {
    const list = await getJson(`${root}/repos/${REPO}/releases?per_page=5`, opts);
    const tags = (Array.isArray(list) ? list : []).filter((r) => r && r.draft !== true && TAG_RE.test(String(r.tag_name || ''))).map((r) => String(r.tag_name));
    if (!tags.length) throw new Error('none of the newest releases has a build tag like b1234');
    const tag = tags.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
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
/** [{ dir, tag, number, rev, at, tested? }]: only plain entries (an absolute path whose last part is llama.cpp-bNNNNN or llama.cpp-bNNNNN-rN);
 *  tested (ms) is there only once the build passed every test (an item without it was never marked: see buildTested). */
function readManifest(dataDir) {
  const m = readJson(path.join(stateDirOf(dataDir), 'manifest.json'));
  return (Array.isArray(m && m.items) ? m.items : []).filter((x) => x && typeof x.dir === 'string' && path.isAbsolute(x.dir) && folderInfo(path.basename(x.dir)))
    .map((x) => ({ dir: x.dir, ...folderInfo(path.basename(x.dir)), at: Number(x.at) || 0, ...(Number.isFinite(x.tested) && x.tested > 0 ? { tested: x.tested } : {}) }));
}
/** Is dir a build folder an earlier update of this hub made and left unfinished: listed in the manifest, a real folder (not a link),
 *  not the build the engine runs and not a build waiting to be switched? Only such a folder may be replaced by a new try. */
function unfinishedBuild(dataDir, dir, { inUse = '' } = {}) {
  try {
    if (!folderInfo(path.basename(dir)) || !readManifest(dataDir).some((x) => x.dir === dir)) return false;
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (inUse && (inUse === dir || String(inUse).startsWith(dir + path.sep))) return false;
    const ready = readJson(path.join(stateDirOf(dataDir), 'ready.json'));
    if (ready && ready.dir === dir) return false;
    return true;
  } catch { return false; }
}
function writeManifest(dataDir, items) { writeJson(path.join(stateDirOf(dataDir), 'manifest.json'), { version: 1, items }); }
function addToManifest(dataDir, dir) {
  const items = readManifest(dataDir).filter((x) => x.dir !== dir);
  const info = folderInfo(path.basename(dir));
  if (!info || !path.isAbsolute(dir)) throw new Error('the build folder is not llama.cpp-<tag> or llama.cpp-<tag>-r<N>');
  items.push({ dir, ...info, at: Date.now() });   // a fresh item: a new build in this folder has not passed anything yet
  writeManifest(dataDir, items);
}
/** The build in dir passed every test: stamps its manifest item. false when dir is not listed. */
function markTested(dataDir, dir) {
  const items = readManifest(dataDir);
  const it = items.find((x) => x.dir === dir);
  if (!it) return false;
  it.tested = Date.now();
  writeManifest(dataDir, items);
  return true;
}
/**
 * Did the build in dir pass its tests? Yes when its manifest item says so (tested). A manifest from before that field: yes when the engine in use
 * is inside dir, or when the settings journal shows the engine was switched to or from bin once (a switch only follows a passed test). Only entries
 * from the item's own build on count (e.at >= item.at), so a folder built again after that switch is not rescued. Any error: false.
 */
function buildTested({ dataDir, dir, bin, inUse = '', journal = null }) {
  try {
    const it = readManifest(dataDir).find((x) => x.dir === dir);
    if (!it) return false;
    if (it.tested) return true;
    if (inUse && (inUse === dir || String(inUse).startsWith(dir + path.sep))) return true;
    const j = journal || require('./settings-journal');
    return j.list({ store: STORE, key: KEY, limit: 500 }).some((e) => (e.after === bin || e.before === bin) && (!it.at || e.at >= it.at));
  } catch { return false; }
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
const writeReady = (dataDir, r) => writeJson(readyFile(dataDir), r, { durable: true });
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
/** True when text names the folder dir as a whole path part: dir ends the text or is followed by a character a folder name cannot go on with (so -r2 is another folder). */
function namesFolder(text, dir) {
  for (let i = text.indexOf(dir); i !== -1; i = text.indexOf(dir, i + 1)) {   // every occurrence, not only the first
    if (!/[A-Za-z0-9._-]/.test(text.charAt(i + dir.length))) return true;
  }
  return false;
}
/** The id of the first local model entry of engine 'command' (enabled or not) whose cmd or env line names the folder dir (its llama-server starts from there), else null. */
function entryUsing(lm, dir, models) {
  const d = String(dir || '');
  if (!d) return null;
  const list = Array.isArray(models) ? models : (lm.state().models || []);
  for (const m of list) {
    if (!m || m.engine !== 'command') continue;
    const texts = [m.cmd, ...(Array.isArray(m.env) ? m.env : [m.env])];   // env lines (a raw string is read as it is)
    if (texts.some((t) => typeof t === 'string' && namesFolder(t, d))) return m.id;
  }
  return null;
}
/**
 * Deletes the hub-made build folders older than the previous one, and only those: listed in the manifest, a direct child of the local-models
 * folder named llama.cpp-bNNNNN, not a link, never the new build, the previous build, the one in use or the one waiting to be switched.
 * A folder a command model entry starts its llama-server from is kept (on disk and in the manifest, so a later cleanup removes it once no entry names it).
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
    const limit = prevItem ? rankOf(prevItem) : (newItem ? rankOf(newItem) : 0);
    const inUse = String(lm.state().llamaServer || '');
    const ready = readReady(dataDir);
    const models = lm.state().models || [];                                          // read once; unreadable entries throw: nothing is deleted
    const keep = [];
    for (const it of items) {
      const protectedDir = it.dir === newDir || it.dir === prevDir || (ready && ready.dir === it.dir) || (inUse && inUse.startsWith(`${it.dir}${path.sep}`));
      if (protectedDir || rankOf(it) >= limit) { keep.push(it); continue; }
      const st = lstatOf(it.dir);
      if (!st) continue;                                                             // already gone: dropped from the manifest
      const usedBy = entryUsing(lm, it.dir, models);
      if (usedBy) { keep.push(it); log(`[engine-update] kept the old build ${it.dir}: the local model ${usedBy} starts its llama-server from it`); continue; }   // its command would not start without it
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
 * rewritten (apply: models load the new engine on their next request) and the old builds are cleaned up. The journal entry is written pending,
 * and committed only when apply reports no problem for the switch; when apply fails, llamaServer is put back, the entry is marked failed and
 * { error } comes back (the ready record stays, so a later engine_update can retry). Resolves { ok, ids, restorable } or { error }.
 */
/** The problem apply() reported for the switch, as words, or null: apply throws, or its problems name an enabled llama.cpp model (they all come from llama-server). */
function applyProblem(lm, r) {
  const probs = Array.isArray(r && r.problems) ? r.problems : [];
  let ids = [];
  try { ids = lm.state().models.filter((m) => m.engine === 'llama.cpp' && m.enabled !== false).map((m) => m.id); } catch { /* none */ }
  const mine = probs.filter((p) => ids.some((id) => String(p).startsWith(`${id}: `)));
  return mine.length ? mine.join('; ') : null;
}
async function switchNow({ dataDir, lm, journal = null, ready, emit = null, log = () => {} }) {
  const bin = ready.bin;
  if (!isFile(bin)) return { error: `the new llama-server (${bin}) is not there any more` };
  const j = journal || require('./settings-journal');
  const cur = String(lm.state().llamaServer || '');
  const before = cur || String((lm.detect().llamaServer || {}).path || '');
  // force: a new engine at the same path needs llama-swap's reload, which an unchanged config file would not cause
  const tryApply = async () => {
    try { const p = applyProblem(lm, await lm.apply({ force: true })); return p ? new Error(p) : null; } catch (e) { return e; }
  };
  if (cur === bin) {   // already stored (an earlier switch that stopped half way): only the proxy's config is left to write
    const err = await tryApply();
    if (err) return { error: `the proxy config was not rewritten (${err.message})` };
    cleanupOld({ dataDir, lm, newDir: ready.dir, previousBin: before, log });
    return { ok: true, already: true, ids: [], restorable: true };
  }
  const actor = { kind: 'lead', agent: ready.agent, user: ready.user, why: WHY };
  const withActor = typeof j.withActor === 'function' ? j.withActor : require('./settings-journal').withActor;   // a journal of another folder (forDir) has no scope of its own
  const res = withActor(actor, () => {
    let entries;
    try { entries = j.recordChange(STORE, [{ key: KEY, before, after: bin }], { actor, why: WHY, pending: true }); }
    catch (e) { return { error: `the change journal could not be written (${e.message})` }; }
    try { lm.update({ llamaServer: bin }); }
    catch (e) { try { j.recordFailure(entries); } catch { /* best effort */ } return { error: e.message }; }
    return { entries };
  });
  if (res.error) return { error: res.error };
  const err = await tryApply();
  if (err) {
    let back = 'the previous engine was put back';
    try { lm.update({ llamaServer: cur }); } catch (e2) { back = `the previous engine could not be put back (${e2.message})`; }
    try { j.recordFailure(res.entries); } catch { /* best effort */ }
    await tryApply();   // the config follows the restored path (best effort)
    return { error: `the proxy config was not rewritten (${err.message}); ${back}` };
  }
  const history = j.commit(res.entries) !== false;
  const ids = history ? res.entries.map((e) => e.id) : [];
  if (ids.length) { try { (emit || ((x) => require('./hub-events').events.publish('settings_changed', { agent: actor.agent, ids: x })))(ids); } catch { /* the journal has it */ } }
  cleanupOld({ dataDir, lm, newDir: ready.dir, previousBin: before, log });
  return { ok: true, ids, restorable: res.entries.every((e) => e.restorable !== false) && history };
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
    if (r.error) { writeReady(dataDir, { ...ready, status: 'ready' }); note(`The new engine is built and tested but could not be switched: ${r.error}. The engine in use is unchanged. Ask again to retry the switch.`); return { switched: false, error: r.error }; }
    clearReady(dataDir);
    note(`Updated the local engine to ${ready.tag}.${r.ids && r.ids.length && r.restorable ? ' The chat strip has Undo for it.' : ' It has no Undo in the chat.'}`);
    return { switched: true, ...r };
  })().catch((e) => ({ switched: false, error: e.message })).finally(() => { active.delete(dataDir); });
  active.set(dataDir, p);
  return p;
}
/** After a hub restart: an engine that was waiting to be switched is waited for again (the 60 minutes start over). */
function resume(o = {}) {
  try {
    const dataDir = o.dataDir || (() => { const jr = require('./jobs').peekJobRunner(); return (jr && jr.dataDir) || path.join(__dirname, '..', 'data'); })();
    const say = o.log || ((t) => console.log(t));
    // a claimed pending record is left when the hub stopped between the claim and the write of ready.json: finish that step now
    let recovered = null;
    try {
      for (const f of fs.readdirSync(stateDirOf(dataDir))) {
        const m = /^job-([A-Za-z0-9_-]{1,64})\.json\.claimed$/.exec(f);
        if (!m) continue;
        const r = recoverClaimed(dataDir, m[1], path.join(stateDirOf(dataDir), f), o, say);
        if (r) recovered = r;
      }
    } catch { /* no state folder: nothing was claimed */ }
    const ready = readReady(dataDir);
    if (ready && ready.status === 'waiting' && !active.has(dataDir)) return waitAndSwitch({ ...o, dataDir });
    return recovered;
  } catch { /* nothing to resume */ }
  return null;
}
/** The claimed record of a job that ended: used up (its spec file removed, the claim removed) once ready.json is written, or at once when there is nothing to keep. */
function useUpClaim(dataDir, spec, claimed) {
  if (spec && typeof spec.specFile === 'string' && /^[0-9a-f]{16}\.json$/.test(spec.specFile)) { try { fs.unlinkSync(path.join(stateDirOf(dataDir), spec.specFile)); } catch { /* gone */ } }
  try { fs.unlinkSync(claimed); } catch { /* gone */ }
}
/**
 * A leftover '<pending>.claimed' at hub start: when its job finished with exit 0 and its build folder holds a llama-server, ready.json is
 * written and the wait for idle and the switch go on; otherwise the record is dropped, and the log says so. Resolves the wait's promise or null.
 */
function recoverClaimed(dataDir, id, claimed, o, say) {
  const spec = readJson(claimed);
  if (!spec || !TAG_RE.test(String(spec.tag || ''))) { useUpClaim(dataDir, spec, claimed); say(`[engine-update] dropped a claimed update record of job ${id} (it could not be read)`); return null; }
  let job = null;
  try { job = typeof o.jobOf === 'function' ? o.jobOf(id) : (() => { const jr = require('./jobs').peekJobRunner(); return jr && jr.jobs && typeof jr.jobs.get === 'function' ? jr.jobs.get(id) : null; })(); } catch { job = null; }
  const bin = path.join(String(spec.dir || ''), 'build', 'bin', 'llama-server');
  const existing = readReady(dataDir);
  if (existing && existing.jobId === String(id)) { useUpClaim(dataDir, spec, claimed); say(`[engine-update] the claimed update record of job ${id} was already written to ready.json; going on from there`); return null; }
  if (!job || job.status !== 'finished' || job.exitCode !== 0 || !isFile(bin)) {
    useUpClaim(dataDir, spec, claimed);
    say(`[engine-update] dropped the claimed update record of job ${id} (${spec.tag}): ${!job ? 'the job is not known any more' : job.status !== 'finished' || job.exitCode !== 0 ? `the job did not finish with exit 0 (${job.status})` : `${bin} is not there`}; nothing was switched`);
    return null;
  }
  writeReady(dataDir, { tag: spec.tag, number: spec.number, commit: spec.commit, dir: spec.dir, bin, status: 'waiting', since: Date.now(), jobId: String(id), agent: spec.agent, user: spec.user });
  useUpClaim(dataDir, spec, claimed);
  say(`[engine-update] recovered the update to ${spec.tag} (job ${id}): the new engine is built and tested; waiting for idle to switch`);
  return waitAndSwitch({ ...o, dataDir });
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
    // the claim stays until ready.json is durably written (a crash in between is recovered by resume()); nothing to keep: it is used up at once
    if (!spec || !TAG_RE.test(String(spec.tag || ''))) { useUpClaim(dataDir, spec, claimed); return ''; }
    if (j.status !== 'finished' || j.exitCode !== 0) { useUpClaim(dataDir, spec, claimed); return `The engine update to ${spec.tag} did not finish, so nothing was switched: the running engine is unchanged.`; }
    const bin = path.join(spec.dir, 'build', 'bin', 'llama-server');
    if (!isFile(bin)) { useUpClaim(dataDir, spec, claimed); return `The engine update to ${spec.tag} finished but ${bin} is not there, so nothing was switched.`; }
    writeReady(dataDir, { tag: spec.tag, number: spec.number, commit: spec.commit, dir: spec.dir, bin, status: 'waiting', since: Date.now(), jobId: String(j.id), agent: spec.agent, user: spec.user });
    useUpClaim(dataDir, spec, claimed);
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
  const m = /llama\.cpp-(b\d+(?:-r\d+)?)[\\/]/.exec(p);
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
      // the proxy's config is rewritten before the entry is committed (restore is synchronous: applyNow, the part of apply that writes the file)
      let problem = null;
      try {
        if (typeof lm.applyNow === 'function') problem = applyProblem(lm, lm.applyNow({ force: true }));
        else Promise.resolve(lm.apply({ force: true })).catch((err) => console.warn(`[engine-update] engine put back, but the proxy config was not rewritten: ${err.message}`));
      } catch (err) { problem = err.message; }
      if (problem) {
        try { lm.update({ llamaServer: a }); } catch { /* the message says so */ }
        try { j.recordFailure(entries); } catch { /* best effort */ }
        try { if (typeof lm.applyNow === 'function') lm.applyNow({ force: true }); } catch { /* best effort */ }
        throw new Error(`the proxy config was not rewritten (${problem}); the engine was left as it was`);
      }
      j.commit(entries);
      return { ok: true };
    },
  };
}

// ── The build script ──────────────────────────────────────────────────────────────────────────────────
const etaText = (ms) => { const d = new Date(Date.now() + ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const tail = (lines, n = 12) => lines.slice(-n).join('\n');
const ERROR_LINE_RE = /error|fail|out of memory|assert|abort|cannot|could not|unable|unsupported|no kernel image|exception/i;
/** The part of a failure message that shows the smoke server's output: the early error lines (when any), then the last lines (when any). */
const outputText = (e) => `${e.firstErrors ? `\nFirst error lines of its output:\n${e.firstErrors}` : ''}${e.lastLines ? `\nLast lines of its output:\n${e.lastLines}` : ''}`;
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
// The script's children (the build, the smoke server) stay in the job's own process group (never detached), are listed here, and are
// stopped by the signal handlers and by every finally: SIGTERM, then SIGKILL after 5 s.
const liveChildren = new Set();
function track(child) { liveChildren.add(child); child.once('exit', () => liveChildren.delete(child)); child.once('error', () => liveChildren.delete(child)); return child; }
async function stopChild(child, { termMs = 5000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode) { liveChildren.delete(child); return; }
  const gone = new Promise((r) => child.once('exit', r));
  try { child.kill('SIGTERM'); } catch { /* gone */ }
  await Promise.race([gone, sleepMs(termMs)]);
  if (child.exitCode === null && !child.signalCode) { try { child.kill('SIGKILL'); } catch { /* gone */ } await Promise.race([gone, sleepMs(2000)]); }
  liveChildren.delete(child);
}
const stopAll = () => Promise.all([...liveChildren].map((c) => stopChild(c)));
/**
 * Starts the new llama-server with a model entry's own arguments (then -ngl 0 -c 512 and a free port) and waits for /health: resolves when it
 * answers ok. The program is started directly (an argument array, shell: false): nothing in the entry is ever read by a shell.
 */
async function smokeModel({ lm, m, bin, healthMs = HEALTH_MAX_MS, pollMs = 1000, log, ngl = 0, card = null, request = false, requestMs = 120000, what = '' }) {
  const port = await freePort();
  const { words } = require('./local-model-tool');   // the word parser the tool uses for the entry's extraArgs
  const args = lm.llamaArgsFor(m, words, { port, ngl, ctx: 512 });
  const env = buildEnv(bin);
  for (const line of Array.isArray(m.env) ? m.env : []) {
    const i = String(line).indexOf('=');
    if (i > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i))) env[line.slice(0, i)] = line.slice(i + 1);
  }
  // a run on one card: that card only, in the order the card list uses (the entry's other env lines stay as they are)
  if (card) { env.CUDA_DEVICE_ORDER = 'PCI_BUS_ID'; env.CUDA_VISIBLE_DEVICES = card.uuid; }
  // a run without a card sees no card at all, set after the entry's own env lines so none can override it: -ngl 0 keeps only the text model
  // off the card, the vision file and the draft model would still go to the first visible card, and a full card makes the loader abort
  else if (Number(ngl) === 0) env.CUDA_VISIBLE_DEVICES = '';
  const lines = [];
  const firstErrors = [];   // the first 6 lines that look like an error, kept as they arrive (a long crash trace pushes them out of `lines`)
  const keep = (d) => {
    for (const l of String(d).split('\n')) {
      if (!l.trim()) continue;
      const t = l.trim().slice(0, 300);
      if (firstErrors.length < 6 && ERROR_LINE_RE.test(t)) firstErrors.push(t);
      lines.push(t);
      if (lines.length > 40) lines.shift();
    }
  };
  log(what || `Testing ${m.id} with the new engine (no GPU, context 512, port ${port})`);
  const child = track(spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env }));
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  let exited = null;
  child.on('exit', (code, sig) => { exited = sig ? `signal ${sig}` : `exit code ${code}`; });
  child.on('error', (e) => { exited = `could not start (${e.message})`; });
  try {
    const end = Date.now() + healthMs;
    while (Date.now() < end) {
      if (exited) throw new Error(`the new llama-server stopped (${exited})`);
      if (await healthOk(port)) {
        log(`${m.id}: the new engine answers /health`);
        if (request) {
          // loading alone does not prove the card's kernels run: one request of one token must be answered 200
          const code = await oneToken(port, requestMs, () => exited);
          if (code !== 200) throw new Error(code === 0 ? `the request of one token got no answer${exited ? ` (the new llama-server stopped: ${exited})` : ''}` : `the request of one token was answered HTTP ${code}`);
          log(`${m.id}: one token was answered`);
        }
        return;
      }
      await sleepMs(pollMs);
    }
    throw new Error(`/health did not answer ok within ${healthMs >= 120000 ? `${Math.round(healthMs / 60000)} minutes` : `${Math.round(healthMs / 1000)} seconds`}`);
  } catch (e) {
    e.lastLines = tail(lines);
    const shown = new Set(lines.slice(-12));
    e.firstErrors = firstErrors.filter((l) => !shown.has(l)).join('\n');
    throw e;
  } finally {
    await stopChild(child);
  }
}
/** One request for one token to /completion: resolves the HTTP status, 0 for no answer (error, stop of the server or the time is up). */
function oneToken(port, ms, stopped = () => null) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ prompt: 'Hi', n_predict: 1, temperature: 0, cache_prompt: false });
    let done = false;
    const end = (c) => { if (!done) { done = true; clearInterval(watch); clearTimeout(limit); resolve(c); } };
    const req = http.request({ host: '127.0.0.1', port, path: '/completion', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => end(res.statusCode)); res.on('error', () => end(0)); });
    req.on('error', () => end(0));
    const limit = setTimeout(() => { req.destroy(); end(0); }, ms);
    const watch = setInterval(() => { if (stopped()) { req.destroy(); end(0); } }, 200);
    req.end(body);
  });
}
const MB = 1024 * 1024;
/** The card's label as the list gives it, else its name or UUID. */
const cardLabel = (c) => String((c && (c.label || c.name || c.uuid)) || 'a graphics card');
/** Runs the whole update. spec: see lib/local-model-tool engineUpdate. Throws a plain Error (the script prints it and exits 1). */
async function runUpdate(spec, o = {}) {
  try { return await runUpdateSteps(spec, o); }
  finally { await stopAll(); }   // no child (build, smoke server) outlives the update, whatever way it ended
}
/**
 * o: { log, gpuCards ({ list() }: the cards, default lib/gpu-cards), gpuChips ({ chipsOf, runsOn }: default lib/gpu-chips), smoke (a stand-in for smokeModel) }.
 * The job script passes none: it uses the real ones.
 */
async function runUpdateSteps(spec, o = {}) {
  const st = { testing: false };
  try { return await updateSteps(spec, o, st); }
  catch (e) { throw st.testing ? new Error(`${e.message}\nTo build it again instead, remove the folder ${path.resolve(String(spec.dir || ''))} first.`) : e; }   // a failed retest says how to get a new build
}
/** The folder's start of a new build: removes the unfinished build of an earlier try (when the card said so), fetches only the tag, checks its commit, builds. */
async function buildFresh(spec, { dir, root, tag, commit, log }) {
  if (lstatOf(dir)) {
    // only the unfinished build folder of an earlier try of this hub, when the owner's card said it is replaced
    if (!(spec.replace === true && spec.dataDir && unfinishedBuild(spec.dataDir, dir, { inUse: spec.inUse || '' }))) throw new Error(`${dir} is already there (a link, a file or a folder): it is not touched. Remove it first.`);
    // a command model entry that starts from this folder would not start again: not removed (the card is checked too, this is the last guard)
    const usedBy = entryUsing(require('./local-models').createLocalModels({ dataDir: spec.lmDataDir }), dir);
    if (usedBy) throw new Error(`the folder ${dir} is used by the local model ${usedBy}: it is not removed. Change that model's command first.`);
    log(`Removing the unfinished build from an earlier try (${dir})`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  log(`Updating the local engine to ${tag} (commit ${commit.slice(0, 12)})`);
  log(`ETA: ${etaText(Number(spec.expectMs) || 20 * 60000)}`);
  const git = (args, label) => {
    const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 16 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw new Error(`${label} failed: ${String((r.stderr || (r.error && r.error.message) || '')).trim().split('\n').slice(-3).join(' ')}`);
    return String(r.stdout || '').trim();
  };
  fs.mkdirSync(root, { recursive: true });
  // The tag with its commit history (llama.cpp's build number is `git rev-list --count HEAD`, so a shallow fetch would build as b1), without the
  // trees and blobs of the old commits (--filter=tree:0); only that tag, no other.
  log(`Fetching ${tag} (its commit history, not the old files), into ${dir}`);
  git(['init', dir], 'git init');
  addToManifest(spec.dataDir, dir);
  git(['-C', dir, 'fetch', '--filter=tree:0', spec.gitUrl || GIT_URL, `refs/tags/${tag}`], 'git fetch');
  git(['-C', dir, 'checkout', '--detach', 'FETCH_HEAD'], 'git checkout');
  const got = git(['-C', dir, 'rev-parse', 'HEAD'], 'git rev-parse').toLowerCase();
  if (got !== commit) throw new Error(`the fetched commit ${got} is not the commit ${commit} the card showed for ${tag}: stopped, nothing was built or switched`);
  log(`The commit matches the card (${commit.slice(0, 12)})`);

  const b = spec.build || {};
  const script = ['set -e', b.env || 'true', ...(Array.isArray(b.steps) ? b.steps : [])].join('\n');
  log(`Building ${tag} (this takes a while)`);
  log(`ETA: ${etaText(Number(spec.expectMs) || 20 * 60000)}`);
  const code = await new Promise((resolve) => {
    const c = track(spawn('sh', ['-c', script], { stdio: ['ignore', 'inherit', 'inherit'] }));
    c.on('error', () => resolve(1)); c.on('exit', (cd) => resolve(cd === null ? 1 : cd));
  });
  if (code !== 0) throw new Error(`the build failed (exit ${code}); the output above shows where`);
}
async function updateSteps(spec, { log = (l) => console.log(l), gpuCards = null, gpuChips = null, smoke = null } = {}, st = {}) {
  const { tag, number, commit } = spec;
  const retest = spec.retest === true;
  if (!TAG_RE.test(String(tag)) || !SHA_RE.test(String(commit))) throw new Error('the spec has no release tag or commit');
  const dir = path.resolve(String(spec.dir || ''));
  const root = path.resolve(String(spec.root || ''));
  const info = folderInfo(path.basename(dir));
  if (path.dirname(dir) !== root || !info || info.tag !== tag) throw new Error('the build folder is not llama.cpp-<tag> (or llama.cpp-<tag>-r<N>) inside the local-models folder');
  if (spec.inUse && (spec.inUse === dir || String(spec.inUse).startsWith(dir + path.sep))) throw new Error(`${dir} is the folder of the engine in use: it is not touched`);
  if (retest) {
    // a complete build that never passed its tests: not removed, fetched or built, only tested again (the same guard as replace)
    if (!(lstatOf(dir) && spec.dataDir && unfinishedBuild(spec.dataDir, dir, { inUse: spec.inUse || '' }))) throw new Error(`the build in ${dir} is not there as an unfinished build of this hub: it is not tested again`);
    st.testing = true;
    log(`Testing the build of ${tag} that is already in ${dir} again (it is not built again)`);
    log(`ETA: ${etaText(Number(spec.expectMs) || 5 * 60000)}`);
  } else await buildFresh(spec, { dir, root, tag, commit, log });
  const bin = path.join(dir, 'build', 'bin', 'llama-server');
  if (!isFile(bin)) throw new Error(`the build finished but ${bin} is not there`);

  // the version check: the build number must be the tag's, and the commit it prints (when it prints one) the expected commit's start
  const v = runningBuild(bin);
  if (v.number !== Number(number)) throw new Error(`the new llama-server reports ${v.text}, not ${tag}`);
  if (retest && !v.commit) throw new Error(`the llama-server reports ${v.text}, without a commit to compare with ${commit.slice(0, 12)}`);   // a build that is only tested must prove which commit it is
  if (v.commit && !commit.startsWith(v.commit)) throw new Error(`the new llama-server reports ${v.text}, but ${tag} is the commit ${commit.slice(0, 12)}`);
  log(`The new llama-server reports ${v.text}`);
  const lm = require('./local-models').createLocalModels({ dataDir: spec.lmDataDir });
  // the graphics cards of this computer and the chips the new build holds code for (a card missing from the build would crash on its first model)
  let cards = [];
  try {
    const gc = gpuCards || require('./gpu-cards').getGpuCards();
    const r = await gc.list({ fresh: true });
    if (r && r.ok && Array.isArray(r.cards)) cards = r.cards;
    else log('The graphics cards could not be listed: the new engine is not checked against them');
  } catch (e) { log(`The graphics cards could not be listed (${e.message}): the new engine is not checked against them`); }
  if (!cards.length) log('No NVIDIA graphics card was listed: no card is checked or tested');
  else {
    const chipsMod = gpuChips || require('./gpu-chips');
    let code = null;
    try { code = await chipsMod.chipsOf(bin); } catch { code = null; }
    for (const c of cards) {
      const runs = code && Number.isFinite(c.chip) ? chipsMod.runsOn(code, c.chip) : null;
      if (runs === false) throw new Error(`the new engine was not built for ${cardLabel(c)}. Nothing was switched`);
      if (runs === null) log(`The code of the new engine could not be read for ${cardLabel(c)} (${code ? 'its chip is not known' : 'no code was found in it'}): it is not checked`);
      else log(`The new engine holds code for ${cardLabel(c)}`);
    }
  }
  const models = lm.state().models.filter((m) => m.engine === 'llama.cpp' && m.enabled !== false);
  if (!models.length) log('No enabled llama.cpp model to test with: the version check is the only test');
  const smokeOf = smoke || smokeModel;
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    log(`Smoke test ${i + 1} of ${models.length}: ${m.id}`);
    try { await smokeOf({ lm, m, bin, healthMs: Number(spec.healthMs) || HEALTH_MAX_MS, pollMs: Number(spec.pollMs) || 1000, log }); }
    catch (e) { throw new Error(`the smoke test failed for the model ${m.id}: ${e.message}.${outputText(e)}\nNothing was switched`); }
  }
  // one short run on each card, with the smallest enabled llama.cpp model file: it must answer one request of one token
  let onCards = 0;
  if (cards.length && models.length) {
    const modelFiles = require('./model-files');
    const sized = models.map((m) => ({ m, bytes: modelFiles.modelBytes(m.path) })).filter((x) => x.bytes > 0).sort((a, b) => a.bytes - b.bytes);
    if (!sized.length) log('No model file could be measured: the cards are not tested with a run');
    else {
      const { m: small, bytes } = sized[0];
      const need = Math.ceil(bytes / MB * 1.2 + 1536);
      // only the model file: no projector, draft or extra arguments; every layer on the card, context 512
      const plain = { id: small.id, engine: 'llama.cpp', path: small.path, mmproj: '', draft: '', draftArgs: '', extraArgs: '', ngl: 99, ctx: 512, env: (Array.isArray(small.env) ? small.env : []).filter((l) => !/^\s*CUDA_VISIBLE_DEVICES\s*=/.test(String(l))) };
      for (const c of cards) {
        if (!Number.isFinite(c.freeMb) || c.freeMb < need) { log(`no room on ${cardLabel(c)} for a test run; its chip is in the build`); continue; }
        log(`Card test: ${small.id} on ${cardLabel(c)} (${need} MB needed, ${Math.floor(c.freeMb)} MB free)`);
        try { await smokeOf({ lm, m: plain, bin, healthMs: Number(spec.healthMs) || HEALTH_MAX_MS, pollMs: Number(spec.pollMs) || 1000, log, ngl: 99, card: c, request: true, requestMs: Number(spec.requestMs) || 120000, what: `Testing ${small.id} with the new engine on ${cardLabel(c)} (-ngl 99, context 512)` }); }
        catch (e) { throw new Error(`the test run on ${cardLabel(c)} failed with the model ${small.id}: ${e.message}.${outputText(e)}\nNothing was switched`); }
        onCards++;
      }
    }
  }
  try { markTested(spec.dataDir, dir); } catch (e) { log(`The build could not be marked as tested (${e.message}): a later update may test it again`); }
  log(`Done: the engine ${tag} is built and tested in ${dir}. The hub switches to it when no local model request is running`);
  return { tag, dir, bin, tested: models.length, testedOnCards: onCards };
}

if (require.main === module) {
  (async () => {
    const specFile = process.argv[2];
    let spec;
    try { spec = JSON.parse(fs.readFileSync(specFile, 'utf8')); } catch (e) { console.error(`engine-update: cannot read the spec ${specFile}: ${e.message}`); process.exit(2); }
    // the job is stopped (cancel, timeout, hub shutdown): the children (build, smoke server) go first, then the script exits non-zero
    let stopping = false;
    for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
      process.on(sig, () => {
        if (stopping) return; stopping = true;
        console.log(`engine-update stopped (${sig}): its child processes are being stopped; nothing was switched`);
        stopAll().catch(() => {}).then(() => process.exit(code));
      });
    }
    try { await runUpdate(spec); process.exit(0); }
    catch (e) { console.log(`engine-update FAILED: ${e.message}`); process.exit(1); }
  })();
}

module.exports = {
  REPO, API_BASE, GIT_URL, USER_AGENT, MIN_FREE_BYTES, IDLE_CHECK_MS, IDLE_MAX_MS, HEALTH_MAX_MS, JOB_TIMEOUT_MINUTES, STORE, KEY, NOT_SWITCHED, TAG_RE,
  FOLDER_RE, folderInfo, folderNameOf, oneToken, smokeModel,
  runningBuild, getJson, latestRelease, expectedTime, readManifest, addToManifest, markTested, buildTested, unfinishedBuild, writeSpec, pendingFileOf, bindJob, readReady, writeReady, clearReady, pendingUpdate,
  whenSettled, whenIdle, folderOfBin, entryUsing, cleanupOld, switchNow, waitAndSwitch, resume, jobFinished, summaryOf, adapterFor, runUpdate, stateDirOf,
};
