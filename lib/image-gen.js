'use strict';
// image-gen.js — the generate_image tool: a picture (photo, illustration, edit of a reference image) made by
// an image model the owner holds a key for, saved into the agent's own Files folder and handed back as a
// markdown image line the chat renders inline. Claude models have no image output, so the picture always
// comes from Google (Gemini image models) or OpenAI (GPT image models); the agent still chooses what to ask.
//
// Models are the owner's choice (settings.imageModels), with current defaults below. "fast" is the cheap,
// quick tier; "best" the quality tier. The hub never prints keys and never writes outside the agent's root.
// The local picture provider needs Linux (/proc) to check files: where it cannot, it refuses rather than guess.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');

// The local picture model (settings.imageLocalCommand): one job at a time install-wide, up to 3 waiting.
const LOCAL_OUT_CAP = 64 * 1024;
const MAX_LOCAL_OUTPUT = 50 * 1024 * 1024;
const LOCAL_MAX_WAITING = 3;
let localRunning = false;
const localWaiting = [];
function acquireLocal() {
  if (!localRunning) { localRunning = true; return Promise.resolve(); }
  if (localWaiting.length >= LOCAL_MAX_WAITING) return Promise.reject(new ImageGenError('The picture model on this computer is busy with other pictures; try again in a few minutes.', 429));
  return new Promise(res => localWaiting.push(res));
}
function releaseLocal() { const next = localWaiting.shift(); if (next) next(); else localRunning = false; }
function localQueueState() { return { running: localRunning, waiting: localWaiting.length }; }

const MAX_SEED = 4294967295;
// undefined (not given), or a whole number 0..4294967295 (a string of digits is accepted); anything else is refused.
function normalizeSeed(seed) {
  if (seed === undefined || seed === null) return undefined;
  const bad = () => new ImageGenError('seed must be a whole number from 0 to 4294967295.');
  let n;
  if (typeof seed === 'number') n = seed;
  else if (typeof seed === 'string' && /^\d{1,10}$/.test(seed.trim())) n = Number(seed.trim());
  else throw bad();
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEED) throw bad();
  return n;
}

// ---- work folders of the local picture program: one parent private to this install and user ----
const LOCAL_UID = typeof process.getuid === 'function' ? process.getuid() : null;
const NOT_PRIVATE_WORDS = "The picture model's work folder in the temporary folder is not private; the picture was not made.";
function defaultWorkParent(installDir = path.resolve(__dirname, '..')) {
  const h = require('crypto').createHash('sha256').update(String(installDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), 'mm-localimg-' + (LOCAL_UID == null ? 'x' : LOCAL_UID) + '-' + h);
}
// A real directory (not a link), ours, with no group/other bits. Without getuid (not Linux) the owner/mode checks are skipped.
function workParentIsPrivate(parent) {
  let st; try { st = fs.lstatSync(parent); } catch { return false; }
  if (!st.isDirectory()) return false;
  if (LOCAL_UID != null && (st.uid !== LOCAL_UID || (st.mode & 0o077) !== 0)) return false;
  return true;
}
function prepareWorkParent(parent, words = NOT_PRIVATE_WORDS) {
  try { fs.mkdirSync(parent, { recursive: true, mode: 0o700 }); } catch {}
  if (!workParentIsPrivate(parent)) throw new ImageGenError(words, 500);
  return parent;
}
// The job records live in the hub's own data folder, where an agent (same Unix user, but no write access there) cannot plant one.
const NOT_PRIVATE_JOBS_WORDS = "The picture model's job records folder is not private; the picture was not made.";
const RECORD_FAILED_WORDS = 'The picture was not made: the hub could not write its job record (is the disk full?).';
function defaultJobsDir() { return path.join(__dirname, '..', 'data', 'local-image-jobs'); }
const mono = () => performance.now();   // monotonic: a clock change cannot stretch or cut a wait

// What /proc says about one process: { pgrp, start } (start = field 22 as a string), or null. Parsed after the last ')'.
function readProcInfo(pid, procRoot = '/proc') {
  try {
    const s = fs.readFileSync(`${procRoot}/${pid}/stat`, 'utf8'); const i = s.lastIndexOf(')');
    if (i < 0) return null;
    const f = s.slice(i + 1).trim().split(/\s+/);
    const pgrp = Number(f[2]);
    if (!Number.isInteger(pgrp) || !f[19]) return null;
    return { pgrp, start: f[19] };
  } catch { return null; }
}
function readBootId(procRoot = '/proc') { try { return fs.readFileSync(`${procRoot}/sys/kernel/random/boot_id`, 'utf8').trim() || null; } catch { return null; } }
// The record of a running job: lets a later start prove that a group is the one this install started.
// Written OUTSIDE the work folder (the program and its agent can write there): <jobsDir>/<job name>.json.
// Returns true only when it was written and (on Linux) carries start and boot; false otherwise (the caller stops the group).
function writeJobRecord(jobsDir, name, pid, fail = false) {
  try {
    if (fail) return false;
    const info = readProcInfo(pid); const boot = readBootId();
    if (LOCAL_UID != null && (!info || !info.start || !boot)) return false;
    const me = readProcInfo(process.pid);
    const rec = { pgid: pid, start: info ? info.start : null, boot, hubPid: process.pid, hubStart: me ? me.start : null };
    const file = path.join(jobsDir, name + '.json'); const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
function removeRecord(file) { try { fs.unlinkSync(file); } catch {} }
// Jobs running now: pgid -> { child, work, record }.
const localJobs = new Map();
const LEADERLESS_HOLD_MS = 30 * 60 * 1000;
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }
// Gone for the synchronous stop: kill(-pgid, 0) says ESRCH, or the scan shows only zombies (an unreaped child cannot be
// reaped while this blocks). A scan that finds no member while kill says the group exists is looked at once more:
// gone only on ESRCH. Any other kill error (EPERM) or any unreadable/live member: not gone.
function _groupGoneSyncWith({ kill, scan }, pgid) {
  if (pgid === undefined) return (g) => _groupGoneSyncWith({ kill, scan }, g);
  try { kill(pgid); } catch (e) { return !!(e && e.code === 'ESRCH'); }
  let s; try { s = scan(pgid); } catch { s = null; }
  if (!s || s.live !== 0 || s.unreadable !== 0) return false;
  if (s.dead > 0) return true;
  try { kill(pgid); } catch (e) { return !!(e && e.code === 'ESRCH'); }
  return false;
}
function groupGoneSync(pgid) { return _groupGoneSyncWith({ kill: (g) => process.kill(-g, 0), scan: scanGroup }, pgid); }
// A stateful "is the group gone" check (state per pgid: when a zombies-only scan was first seen); see _groupGoneDecision.
function makeGroupGone() {
  const states = new Map();
  const check = (pgid) => {
    if (!states.has(pgid)) states.set(pgid, {});
    return _groupGoneDecision(pgid, { scan: scanGroup, kill: (g) => process.kill(-g, 0), now: mono }, states.get(pgid));
  };
  // for the synchronous stop below: has this group been seen with zombies only (the first of the two looks it needs)?
  check.zombieSeen = (pgid) => !!(states.get(pgid) && states.get(pgid).zombieAt != null);
  return check;
}
// termOnly: send SIGTERM to every registered group and return at once. Otherwise TERM, wait killAfterMs, KILL, wait finalWaitMs.
function stopLocalJobs({ killAfterMs = 10000, finalWaitMs = 2000, termOnly = false, log = () => {} } = {}) {
  const res = { stopped: 0, stillRunning: 0 };
  try {
    const jobs = [...localJobs.entries()];
    if (!jobs.length) return res;
    const sig = (pgid, job, s) => { try { process.kill(-pgid, s); } catch { try { job.child.kill(s); } catch {} } };
    for (const [pgid, job] of jobs) sig(pgid, job, 'SIGTERM');
    if (termOnly) { res.signalled = jobs.length; return res; }
    let pending = jobs.slice();
    // the conservative check (ESRCH, or zombies only on two looks 200 ms apart), one state per group across the polls
    const goneNow = makeGroupGone();
    const waitGone = (ms) => {
      const end = mono() + ms;
      for (;;) {
        pending = pending.filter(([g]) => !goneNow(g));
        if (!pending.length) return;
        // A look at /proc takes as long as the computer is busy (seconds with a thousand processes and no free core). When the
        // time is up with a group's first zombies-only look just made, that group still gets the second look it needs, or a
        // group that is already dead would be reported as still running. Only a group in that state extends the wait, once.
        if (mono() >= end && !pending.some(([g]) => goneNow.zombieSeen(g))) return;
        sleepSync(100);
      }
    };
    waitGone(killAfterMs);
    if (pending.length) { for (const [pgid, job] of pending) sig(pgid, job, 'SIGKILL'); waitGone(finalWaitMs); }
    const left = new Set(pending.map(p => p[0]));
    for (const [pgid, job] of jobs) {
      if (left.has(pgid)) { res.stillRunning++; try { log(`[image] local picture model (process group ${pgid}) did not stop; its job record stays for the next start`); } catch {} continue; }
      res.stopped++;
      try { fs.rmSync(job.work, { recursive: true, force: true }); } catch {}
      if (job.record) removeRecord(job.record);
    }
  } catch {}
  return res;
}
// The job record in a file: bounded, no link followed, a regular file of ours. null when it cannot be used.
function readRecordFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (LOCAL_UID != null && st.uid !== LOCAL_UID)) return null;
    const b = Buffer.alloc(4096); const n = fs.readSync(fd, b, 0, 4096, 0);
    const rec = JSON.parse(b.subarray(0, n).toString('utf8'));
    return rec && typeof rec === 'object' ? rec : null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
// At start: for every job record (they live where agents cannot write) stop a picture program an earlier run left behind
// (only when proven ours), then remove the record and the work folder. Work folders with no record are only removed.
// Test hooks: signal(pgid, sig) replaces the kill, isGone(pgid) replaces the "is it gone" check.
async function cleanupLocalLeftovers({ workParent, jobsDir, killAfterMs = 10000, finalWaitMs = 2000, log = () => {}, procRoot = '/proc', signal = (g, s) => process.kill(-g, s), isGone = null } = {}) {
  const sum = { folders: 0, stopped: 0, notOurs: 0, skipped: 0 };
  const say = (m) => { try { log(m); } catch {} };
  const parent = workParent || defaultWorkParent();
  const jdir = jobsDir || defaultJobsDir();
  const parentExists = (() => { try { fs.lstatSync(parent); return true; } catch { return false; } })();
  const jdirExists = (() => { try { fs.lstatSync(jdir); return true; } catch { return false; } })();
  if (!parentExists && !jdirExists) return sum;
  if (jdirExists && !workParentIsPrivate(jdir)) { say('[image] the picture model\'s job records folder is not private; leftovers were not touched'); return sum; }
  let foldersOk = parentExists;
  if (parentExists && !workParentIsPrivate(parent)) { foldersOk = false; say('[image] the picture model\'s work folder is not private; leftovers were not touched'); if (!jdirExists) return sum; }
  try { await acquireLocal(); } catch { return sum; }
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const goneCheck = typeof isGone === 'function' ? isGone : makeGroupGone();
  const waitGone = async (pgid, ms) => {
    const end = mono() + ms;
    for (;;) {
      if (goneCheck(pgid)) return true;
      if (mono() >= end) return false;
      await wait(100);
    }
  };
  // a work folder is removed only when it is a real directory of ours (never a link)
  const removeFolder = (name) => {
    if (!foldersOk) return;
    const dir = path.join(parent, name);
    let ls; try { ls = fs.lstatSync(dir); } catch { return; }
    if (!ls.isDirectory() || (LOCAL_UID != null && ls.uid !== LOCAL_UID)) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); sum.folders++; } catch {}
  };
  const survivors = [];   // { pgid, name, record }: still running after SIGKILL; the queue stays held for them
  try {
    const recordNames = new Set();
    // a records folder that cannot be listed: nothing is touched (a work folder might belong to a record not read)
    let files = []; let listFailed = false;
    if (jdirExists) { try { files = fs.readdirSync(jdir); } catch { listFailed = true; say('[image] the picture model\'s job records could not be listed; leftovers were not touched'); } }
    for (const fn of files) {
      const m = /^(job-[^/]+)\.json$/.exec(fn);
      if (!m) continue;
      const name = m[1]; const file = path.join(jdir, fn);
      recordNames.add(name);
      const rec = readRecordFile(file);
      let keep = false;
      if (rec && Number.isInteger(rec.pgid) && rec.pgid > 1) {
        const pgid = rec.pgid;
        // another hub of this install is running now (same pid, same start time): its jobs are not ours to touch
        const hub = Number.isInteger(rec.hubPid) && rec.hubPid > 0 && typeof rec.hubStart === 'string' ? readProcInfo(rec.hubPid, procRoot) : null;
        if (hub && hub.start === rec.hubStart) { sum.skipped++; say(`[image] leftover picture record ${name}: the hub that made it (pid ${rec.hubPid}) is still running; left alone`); continue; }
        const info = readProcInfo(pgid, procRoot); const boot = readBootId(procRoot);
        if (!info) {
          // the leader is gone; whether the group is, only kill can tell, and ownership cannot be proven without the leader
          let exists = true; try { signal(pgid, 0); } catch (e) { if (e && e.code === 'ESRCH') exists = false; }
          // nothing is signalled, but the queue stays closed while the group exists (at most LEADERLESS_HOLD_MS): it may still hold the GPU
          if (exists) { keep = true; sum.notOurs++; survivors.push({ pgid, name, record: file, until: mono() + LEADERLESS_HOLD_MS }); say(`[image] leftover picture record ${name}: process group ${pgid} still exists but its leader is gone; not proven ours, nothing was signalled, the record stays and the picture queue waits for it (at most 30 minutes)`); }
        } else {
          const ours = !!(boot && typeof rec.boot === 'string' && rec.boot === boot && typeof rec.start === 'string' && rec.start === info.start && info.pgrp === pgid);
          if (!ours) { sum.notOurs++; say(`[image] leftover picture record ${name}: process group ${pgid} is not proven to be ours; nothing was signalled`); }
          else {
            try { signal(pgid, 'SIGTERM'); } catch {}
            let gone = await waitGone(pgid, killAfterMs);
            if (!gone) { try { signal(pgid, 'SIGKILL'); } catch {} gone = await waitGone(pgid, finalWaitMs); }
            if (gone) sum.stopped++; else { keep = true; survivors.push({ pgid, name, record: file }); say(`[image] leftover picture program (process group ${pgid}) is still running after it was killed; its record ${name} stays and the picture queue stays closed until it is gone`); }
          }
        }
      }
      if (!keep) { removeRecord(file); removeFolder(name); }
    }
    // work folders nobody has a record for: just folders (nothing is signalled)
    if (foldersOk && !listFailed) {
      let names = []; try { names = fs.readdirSync(parent); } catch {}
      for (const nm of names) { if (nm.startsWith('job-') && !recordNames.has(nm)) removeFolder(nm); }
    }
  } catch {}
  finally {
    if (!survivors.length) releaseLocal();
    else {
      // the queue is released only when every survivor is really gone: a new picture must not start beside a running one
      const iv = setInterval(() => {
        for (let i = survivors.length - 1; i >= 0; i--) {
          const s = survivors[i];
          let gone = false; try { gone = !!goneCheck(s.pgid); } catch {}
          if (!gone) {
            // a leaderless group (never proven ours) holds the queue only so long; its record stays for the next start
            if (s.until != null && mono() >= s.until) { survivors.splice(i, 1); say(`[image] process group ${s.pgid} still exists after 30 minutes; the picture queue opens again (its record stays)`); }
            continue;
          }
          survivors.splice(i, 1); removeRecord(s.record); removeFolder(s.name);
        }
        if (survivors.length) return;
        clearInterval(iv); say('[image] the leftover picture program is gone; the picture queue is open again'); releaseLocal();
      }, 1000);
      if (iv.unref) iv.unref();
    }
  }
  return sum;
}

const DEFAULT_MODELS = {
  google: { fast: 'gemini-3.1-flash-image', best: 'gemini-3-pro-image' },
  openai: { fast: 'gpt-image-1-mini', best: 'gpt-image-2' },
};
const PROVIDERS = Object.keys(DEFAULT_MODELS);
const SIZES = { square: { aspect: '1:1', openai: '1024x1024' }, landscape: { aspect: '16:9', openai: '1536x1024' }, portrait: { aspect: '9:16', openai: '1024x1536' } };
const MAX_PROMPT = 4000;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

class ImageGenError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

function slug(s) { return String(s || 'image').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image'; }
function stamp(now) { const d = new Date(now()); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }
function isUnder(p, root) { const rel = path.relative(root, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); }

/**
 * createImageGen({ fetchImpl, getProviderKey, getSetting, now }) -> { generate, models, providers }
 *   generate({ agentName, root, extraRoots, prompt, provider, quality, size, reference, filename, log })
 *     root: the agent's Files folder (where the picture is saved under images/); extraRoots: other folders a
 *     reference image may be read from (the agent's workspace). Returns { path, markdown, provider, model, bytes, ms, note }.
 */
function createImageGen({ fetchImpl = (...a) => fetch(...a), getProviderKey, getSetting = () => undefined, now = () => Date.now(), spendRefusal = (a) => require('./spend-gate').refusal(a), workParent = null, jobsDir = null, failRecord = false,
  // A person with "Full control of their own agents" (lib/own-agents): their picture calls are checked against their own monthly limit and booked.
  // Like lib/spend-gate: only where the hub's own ledger exists (a unit test or script without one never reads the accounts or agents files).
  personOf = (a) => (require('./ledger').peekLedger() ? require('./own-agents').personOf(a) : null),
  personRefusal = (a, m) => require('./own-agents').paidRefusalForAgent(a, m),
  personBudget = (id) => { const l = require('./ledger').peekLedger(); if (!l) throw new Error('no ledger'); return { limitUsd: require('./own-agents').controlOf(id).monthlyUsd, spentUsd: Number(l.personMonth(String(id)).total) + Number(l.heldFor(String(id))) }; },
  priceOf = (m) => require('./ledger').pictureCost(m),
  book = (rec) => { const l = require('./ledger').peekLedger(); if (l) l.record(rec); },
  reserve = (key, agent, usd) => { const l = require('./ledger').peekLedger(); if (!l) throw new ImageGenError('Your Maestro could not check your monthly limit, so no picture that costs money was made.', 402); l.hold(key, agent, usd); },
  release = (key) => { const l = require('./ledger').peekLedger(); if (l) l.release(key); } } = {}) {
  // Money set aside for pictures that are on their way (person id -> USD), so two pictures at the same time cannot both pass on the last cents.
  function models() {
    const o = getSetting('imageModels') || {};
    const out = {};
    for (const p of PROVIDERS) out[p] = { ...DEFAULT_MODELS[p], ...((o && o[p]) || {}) };
    return out;
  }
  function pick({ provider, quality }) {
    const p = String(provider || getSetting('imageProvider') || 'google').toLowerCase();
    if (!PROVIDERS.includes(p)) throw new ImageGenError(`provider must be one of ${PROVIDERS.join(', ')}`);
    const q = String(quality || 'fast').toLowerCase();
    if (!['fast', 'best'].includes(q)) throw new ImageGenError('quality must be "fast" or "best"');
    const key = getProviderKey(p === 'google' ? 'google' : 'openai');
    if (!key) throw new ImageGenError(`No ${p === 'google' ? 'Google (Gemini)' : 'OpenAI'} API key is set on this hub, so no picture can be made with ${p}. The owner adds keys in Settings.`, 503);
    return { provider: p, quality: q, model: models()[p][q], key };
  }
  function readReference(reference, roots) {
    if (!reference) return null;
    const abs = path.resolve(String(reference));
    if (!roots.some(r => isUnder(abs, r))) throw new ImageGenError('The reference image must be in your own Files folder or workspace.');
    let st; try { st = fs.statSync(abs); } catch { throw new ImageGenError(`Reference image not found: ${abs}`); }
    if (!st.isFile() || st.size > MAX_REFERENCE_BYTES) throw new ImageGenError('Reference image must be a file under 20 MB.');
    const mime = MIME[path.extname(abs).toLowerCase()];
    if (!mime) throw new ImageGenError('Reference image must be png, jpg, webp or gif.');
    return { abs, mime, data: fs.readFileSync(abs) };
  }

  async function google({ model, key, prompt, size, ref }) {
    const parts = [];
    if (ref) parts.push({ inlineData: { mimeType: ref.mime, data: ref.data.toString('base64') } });
    parts.push({ text: prompt });
    const body = { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'], imageConfig: { aspectRatio: SIZES[size].aspect } } };
    const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ImageGenError(`Google image model ${model} refused (${r.status}): ${String(j.error && j.error.message || JSON.stringify(j)).slice(0, 300)}`, 502);
    const cparts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
    const img = cparts.find(p => p.inlineData && /^image\//.test(p.inlineData.mimeType || ''));
    const text = cparts.filter(p => typeof p.text === 'string').map(p => p.text).join(' ').trim();
    if (!img) throw new ImageGenError(`Google image model ${model} returned no image${text ? `: ${text.slice(0, 300)}` : ''}${j.promptFeedback ? ` (${JSON.stringify(j.promptFeedback).slice(0, 200)})` : ''}`, 502);
    return { buffer: Buffer.from(img.inlineData.data, 'base64'), mime: img.inlineData.mimeType, note: text || null };
  }

  async function openai({ model, key, prompt, size, ref }) {
    let r;
    if (ref) {
      const form = new FormData();
      form.append('model', model); form.append('prompt', prompt); form.append('size', SIZES[size].openai); form.append('n', '1');
      form.append('image[]', new Blob([ref.data], { type: ref.mime }), path.basename(ref.abs));
      r = await fetchImpl('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(180000) });
    } else {
      r = await fetchImpl('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, prompt, size: SIZES[size].openai, n: 1 }), signal: AbortSignal.timeout(180000) });
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ImageGenError(`OpenAI image model ${model} refused (${r.status}): ${String(j.error && j.error.message || JSON.stringify(j)).slice(0, 300)}`, 502);
    const d = (j.data || [])[0];
    if (!d || !d.b64_json) throw new ImageGenError(`OpenAI image model ${model} returned no image.`, 502);
    return { buffer: Buffer.from(d.b64_json, 'base64'), mime: 'image/png', note: d.revised_prompt || null };
  }

  // ---- local: a picture-editing program on this computer (settings.imageLocalCommand), run by the hub itself ----
  const SET_HINT = ' The owner can fix it in Settings (Local picture model).';
  function localCommand() {
    const cmd = getSetting('imageLocalCommand');
    if (typeof cmd !== 'string' || !cmd.trim()) throw new ImageGenError('No picture model is set up on this computer. The owner can set one in Settings (Local picture model).', 503);
    const c = cmd.trim();
    let why = null;
    if (!path.isAbsolute(c)) why = 'it is not an absolute path';
    else {
      try {
        const st = fs.statSync(c);
        if (!st.isFile()) why = 'it is not a file';
        else fs.accessSync(c, fs.constants.X_OK);
      } catch (e) { why = e && e.code === 'ENOENT' ? 'the file does not exist' : e && (e.code === 'EACCES' || e.code === 'EPERM') ? 'the file is not executable' : 'it cannot be read'; }
    }
    if (why) throw new ImageGenError(`The local picture model's command is not usable: ${why}.${SET_HINT}`, 503);
    return c;
  }
  function realRoots(roots) { const out = []; for (const r of roots) { try { out.push(fs.realpathSync(r)); } catch {} } return out; }
  function localFile(given, label, roots, exts) {
    if (typeof given !== 'string' || !path.isAbsolute(given)) throw new ImageGenError(`The ${label} must be given as an absolute path in your own Files folder or workspace.`);
    let ls; try { ls = fs.lstatSync(given); } catch { throw new ImageGenError(`The ${label} was not found: ${given}`); }
    if (ls.isSymbolicLink()) throw new ImageGenError(`The ${label} must be the picture file itself, not a symbolic link.`);
    let real; try { real = fs.realpathSync(given); } catch { throw new ImageGenError(`The ${label} was not found: ${given}`); }
    if (!roots.some(r => isUnder(real, r))) throw new ImageGenError(`The ${label} must be in your own Files folder or workspace.`);
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_REFERENCE_BYTES) throw new ImageGenError(`The ${label} must be a file under 20 MB.`);
    if (!exts.includes(path.extname(real).toLowerCase())) throw new ImageGenError(`The ${label} must be ${exts.map(e => e.slice(1)).join(', ')}.`);
    return real;
  }
  // Copy a checked picture into the private work folder without following links and without a check-then-use gap:
  // open with O_NOFOLLOW, then judge the open file itself (type, size, real location) and read from that descriptor.
  // The real location of an open file, or null when it cannot be told.
  // Only /proc tells it for certain; there is no fallback.
  function fdLocation(fd) {
    try { return fs.realpathSync(`/proc/self/fd/${fd}`); } catch { return null; }
  }
  // Read at most `limit` bytes from an open file, in 64 KB chunks (a growing or lying file cannot make the hub read without end).
  function readFdBounded(fd, limit) {
    const chunks = []; let total = 0;
    while (total < limit) {
      const b = Buffer.allocUnsafe(Math.min(65536, limit - total));
      const n = fs.readSync(fd, b, 0, b.length, null);
      if (n <= 0) break;
      chunks.push(n === b.length ? b : b.subarray(0, n)); total += n;
    }
    return Buffer.concat(chunks, total);
  }
  function copyIn(given, label, roots, exts, destBase) {
    const real = localFile(given, label, roots, exts);
    const ext = path.extname(real).toLowerCase();
    let fd;
    try {
      // O_NONBLOCK: a file swapped for a named pipe after the checks must not block the hub on open (fstat then refuses it)
      try { fd = fs.openSync(given, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
      catch (e) { throw new ImageGenError(e && e.code === 'ELOOP' ? `The ${label} must be the picture file itself, not a symbolic link.` : `The ${label} could not be read: ${given}`); }
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_REFERENCE_BYTES) throw new ImageGenError(`The ${label} must be a file under 20 MB.`);
      // where the open file really is: only through /proc; if that cannot tell, the file is not used
      const where = fdLocation(fd);
      if (!where) throw new ImageGenError(`The ${label} could not be checked on this computer, so it was not used.`);
      if (!roots.some(r => isUnder(where, r))) throw new ImageGenError(`The ${label} must be in your own Files folder or workspace.`);
      const data = readFdBounded(fd, MAX_REFERENCE_BYTES + 1);
      if (data.length > MAX_REFERENCE_BYTES) throw new ImageGenError(`The ${label} must be a file under 20 MB.`);
      const dest = destBase + ext;
      fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 });
      return dest;
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  }
  function magicOk(b) {
    const n = b.length;
    if (n < 4) return false;
    return b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) || (n >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP');
  }
  // Read the program's output through one open file: no link followed, a regular file, bounded.
  function readOutput(file) {
    const bad = () => new ImageGenError('The local picture model finished but left no usable picture.', 502);
    let fd;
    try {
      try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { throw bad(); }
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_OUTPUT) throw bad();
      const data = readFdBounded(fd, MAX_LOCAL_OUTPUT + 1);
      if (data.length <= 0 || data.length > MAX_LOCAL_OUTPUT || !magicOk(data)) throw bad();
      return data;
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  }
  // Create the final picture file and put the bytes in it; judge the file that was really created (the folder may have
  // been swapped for a link after the checks, and node has no openat), and take it back if it landed outside.
  // The images folder is opened first and held; the file is created THROUGH the held folder (/proc/self/fd/<dirfd>/<name>),
  // so nothing can ever be created outside the folder the hub opened. Returns the path as the agent knows it.
  function saveInto(root, base, data, afterPin) {
    const imagesPath = path.join(path.resolve(root), 'images');
    const linkWords = 'Your images folder is a symbolic link; the picture was not made.';
    const changedWords = 'Your images folder changed while the picture was being saved; the picture was not saved.';
    let dirfd;
    try { dirfd = fs.openSync(imagesPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); }
    catch (e) {
      if (e && (e.code === 'ELOOP' || e.code === 'ENOTDIR')) throw new ImageGenError(linkWords, 409);
      throw new ImageGenError(`The picture could not be saved in your images folder: ${reasonLine(e && e.message)}`, 500);
    }
    try {
      let ok = false;
      try { ok = fs.realpathSync('/proc/self/fd/' + dirfd) === path.join(fs.realpathSync(root), 'images'); } catch {}
      if (!ok) throw new ImageGenError(changedWords, 409);
      if (typeof afterPin === 'function') afterPin(imagesPath);   // test hook: the folder is held; a later swap must not matter
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
      for (let n = 1; n <= 20; n++) {
        const name = n === 1 ? `${base}.png` : `${base}-${n}.png`;
        let fd;
        try { fd = fs.openSync('/proc/self/fd/' + dirfd + '/' + name, flags, 0o644); }
        catch (e) { if (e && (e.code === 'EEXIST' || e.code === 'ELOOP')) continue; throw new ImageGenError(`The picture could not be saved in your images folder: ${reasonLine(e && e.message)}`, 500); }
        try {
          let off = 0; while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
        } catch (e) {
          // never delete by path: an unwanted file is emptied through its descriptor
          try { fs.ftruncateSync(fd, 0); } catch {}
          try { fs.closeSync(fd); } catch {}
          throw new ImageGenError(`The picture could not be saved in your images folder: ${reasonLine(e && e.message)}`, 500);
        }
        // the path the agent will get must lead to the file just written (no deletes if it does not)
        const movedWords = 'Your images folder changed while the picture was being saved; the picture was not saved where you can find it.';
        try {
          const wst = fs.fstatSync(fd);
          const returned = path.join(imagesPath, name);
          let good = false;
          try {
            if (fs.lstatSync(imagesPath).isDirectory()) { const rs = fs.statSync(returned); good = rs.dev === wst.dev && rs.ino === wst.ino; }
          } catch {}
          if (!good) throw new ImageGenError(movedWords, 409);
          return returned;
        } finally { try { fs.closeSync(fd); } catch {} }
      }
      throw new ImageGenError('The picture could not be saved: too many pictures with that name in your images folder.', 500);
    } finally { try { fs.closeSync(dirfd); } catch {} }
  }
  const groupGone = makeGroupGone();
  // test hook: failRecord (true, or a function of the program's pid returning true) makes the record write fail
  const failRecordNow = (pid) => (typeof failRecord === 'function' ? !!failRecord(pid) : !!failRecord);
  // job: { dir: the private job-records folder, name: the job's name } (the record is <dir>/<name>.json)
  function runProgram(cmd, args, timeoutMs, { killAfterMs = 10000, graceMs = 15000, log = () => {}, goneCheck = groupGone, work = null, job = null } = {}) {
    return new Promise((resolve) => {
      let out = '', err = '', timedOut = false, recordFailed = false, stopping = false, finished = false, spawnErr = null, stillRunning = false, timer = null, poll = null, child, pgid = null, regPid = null;
      const finish = (code) => { if (finished) return; finished = true; clearTimeout(timer); clearInterval(poll); if (regPid != null && !stillRunning) localJobs.delete(regPid); resolve({ code, out, err, timedOut, recordFailed, spawnErr, stillRunning, pid: pgid }); };
      try {
        child = spawn(cmd, args, { shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8' } });
      } catch (e) { return resolve({ code: null, out, err, timedOut: false, spawnErr: e }); }
      const cap = (cur, d) => { const s = cur + d.toString('utf8'); return s.length > LOCAL_OUT_CAP ? s.slice(s.length - LOCAL_OUT_CAP) : s; };
      child.stdout.on('data', d => { out = cap(out, d); });
      child.stderr.on('data', d => { err = cap(err, d); });
      child.on('error', e => { spawnErr = e; finish(null); });
      // a stopped program is "done" only when its whole group is gone (the poll below), never on its leader's exit alone
      child.on('close', (code) => { if (!stopping) finish(code); });
      // stop the whole group: SIGTERM, SIGKILL after killAfterMs, give up (stillRunning) after graceMs more
      const beginStop = () => {
        stopping = true; clearTimeout(timer);
        const pid = child.pid; pgid = pid;
        const sig = (s) => { try { process.kill(-pid, s); } catch { try { child.kill(s); } catch {} } };
        sig('SIGTERM');
        const t0 = mono(); let killed = false;
        poll = setInterval(() => {
          if (goneCheck(pid)) return finish(null);
          const el = mono() - t0;
          if (!killed && el >= killAfterMs) { killed = true; sig('SIGKILL'); }
          if (el >= killAfterMs + graceMs) { stillRunning = true; log(`[image] local picture model (process group ${pid}) is still there ${Math.round(el / 1000)} s after it was told to stop`); finish(null); }
        }, 200);
      };
      timer = setTimeout(() => { timedOut = true; beginStop(); }, timeoutMs);
      if (Number.isInteger(child.pid) && work) {
        regPid = child.pid;
        const record = job ? path.join(job.dir, job.name + '.json') : null;
        localJobs.set(regPid, { child, work, record });
        // no record, no program: a group the next start could not find must not be left running
        if (!job || failRecordNow(child.pid) || !writeJobRecord(job.dir, job.name, child.pid)) { recordFailed = true; beginStop(); }
      }
    });
  }
  function reasonLine(s) {
    const lines = String(s || '').split('\n').map(l => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()).filter(Boolean);
    return (lines[lines.length - 1] || '').slice(0, 300);
  }
  function lastLine(s) { const lines = String(s || '').split('\n').map(l => l.trim()).filter(Boolean); return lines[lines.length - 1] || ''; }

  // the setting and the members rule, read fresh each time (also again after a wait in the queue)
  function localAccess(memberOwned) {
    const cmd = localCommand();
    if (memberOwned && getSetting('imageLocalMembers') !== true) throw new ImageGenError("The picture model on this computer is not open to members' agents. The owner can allow it in Settings (Local picture model for members).", 403);
    return cmd;
  }

  async function generateLocal({ agentName, root, extraRoots, prompt, size, reference, mask, seed, filename, memberOwned, localTimeoutMs, localKillAfterMs, localGraceMs, groupGoneCheck, beforeSave, afterPin, log }) {
    // the instruction is a positional argument: one starting with a dash would be read by the program as an option
    if (String(prompt).trim().startsWith('-')) throw new ImageGenError('The instruction must not start with a dash.');
    localAccess(memberOwned);
    if (!reference) throw new ImageGenError('The local picture model edits a picture you give it: pass reference (a picture in your Files folder). For a new picture from a description, use google or openai.');
    const roots = realRoots([root, ...extraRoots].filter(r => typeof r === 'string' && r).map(r => path.resolve(r)));
    const dir = path.join(path.resolve(root), 'images');
    const imagesLinkCheck = () => { try { if (fs.lstatSync(dir).isSymbolicLink()) throw new ImageGenError('Your images folder is a symbolic link; the picture was not made.', 409); } catch (e) { if (e instanceof ImageGenError) throw e; } };
    let timeoutMs = Number.isFinite(localTimeoutMs) && localTimeoutMs > 0 ? localTimeoutMs : null;
    if (!timeoutMs) { const s = Number(getSetting('imageLocalTimeoutSec')); timeoutMs = (Number.isFinite(s) && s > 0 ? Math.min(3600, Math.max(30, s)) : 300) * 1000; }

    // The program never touches the agent's folder: it works in a private folder, and only the hub copies the result in.
    // the slot first: nothing is staged while the call only waits
    const tq = now();
    await acquireLocal();
    // the slot is released exactly once: at the end of the call, or (a stopped program still alive) when its group is gone
    let released = false;
    const releaseOnce = () => { if (released) return; released = true; releaseLocal(); };
    let held = false;
    const goneCheck = typeof groupGoneCheck === 'function' ? groupGoneCheck : groupGone;
    try {
      const waitedS = Math.round((now() - tq) / 1000);
      localAccess(memberOwned);   // a change made while this call waited applies
      const parentDir = prepareWorkParent(workParent || defaultWorkParent());
      const recordsDir = prepareWorkParent(jobsDir || defaultJobsDir(), NOT_PRIVATE_JOBS_WORDS);   // both checked before anything is made
      const work = fs.mkdtempSync(path.join(parentDir, 'job-'));
      const recordFile = path.join(recordsDir, path.basename(work) + '.json');
      let recordKept = false;   // a stopped program still running: its record stays until the hold poll sees the group gone
      try {
      const inputPath = copyIn(reference, 'reference image', roots, ['.png', '.jpg', '.jpeg', '.webp'], path.join(work, 'input'));
      const maskPath = mask ? copyIn(mask, 'mask image', roots, ['.png'], path.join(work, 'mask')) : null;
      imagesLinkCheck();
      {
        const cmd2 = localAccess(memberOwned);
        const outPath = path.join(work, 'output.png');
        const args = [inputPath, prompt, '-o', outPath];
        if (maskPath) args.push('--mask', maskPath);
        if (Number.isInteger(seed)) args.push('--seed', String(seed));
        const t0 = now();
        const res = await runProgram(cmd2, args, timeoutMs, { killAfterMs: Number.isFinite(localKillAfterMs) && localKillAfterMs > 0 ? localKillAfterMs : 10000, graceMs: Number.isFinite(localGraceMs) && localGraceMs > 0 ? localGraceMs : 15000, log, goneCheck, work, job: { dir: recordsDir, name: path.basename(work) } });
        if (res.stillRunning && res.pid) {
          // the caller gets its answer now, but the queue stays closed until the program's group is really gone
          held = true; recordKept = true;
          const gpid = res.pid;
          const iv = setInterval(() => {
            let gone = false; try { gone = !!goneCheck(gpid); } catch {}
            if (!gone) return;
            clearInterval(iv); localJobs.delete(gpid); removeRecord(recordFile);
            try { log(`[image] local picture model (process group ${gpid}) is gone; the picture queue is open again`); } catch {}
            releaseOnce();
          }, 1000);
          if (iv.unref) iv.unref();
        }
        if (res.recordFailed) throw new ImageGenError(RECORD_FAILED_WORDS, 500);
        if (res.spawnErr) throw new ImageGenError(`The local picture model could not be started: ${reasonLine(res.spawnErr.message) || res.spawnErr.code}.${SET_HINT}`, 503);
        if (res.timedOut) { const mins = Math.max(1, Math.round(timeoutMs / 60000)); throw new ImageGenError(`The local picture model did not finish within ${mins} minute${mins === 1 ? '' : 's'}; it was stopped. Try again, or ask for a smaller edit.${res.stillRunning ? ' The picture model may still be running; the next picture waits.' : ''}`, 504); }
        if (res.code !== 0) { const why = reasonLine(res.err); throw new ImageGenError(`The local picture model failed${why ? `: ${why}` : ` (exit code ${res.code})`}`, 502); }
        let seedUsed = Number.isInteger(seed) ? seed : null, seedReported = false;
        { let m, last = null; const re = /\bseed[ :=]+(\d{1,10})\b/gi; while ((m = re.exec(res.err || ''))) last = m[1];
          if (last != null && Number(last) <= MAX_SEED) { seedUsed = Number(last); seedReported = true; } }
        const data = readOutput(outPath);
        const printed = lastLine(res.out);
        if (printed && path.resolve(printed) !== path.resolve(outPath)) throw new ImageGenError('The local picture model finished but named a different output path than the one it was given; both are expected to match.', 502);
        const ms = now() - t0;
        // place it in the Files folder: a name that does not exist yet, never overwriting or following anything
        fs.mkdirSync(dir, { recursive: true });
        imagesLinkCheck();
        if (typeof beforeSave === 'function') beforeSave(dir);   // test hook: lets a test swap the folder at the worst moment
        const base = filename ? slug(String(filename).replace(/\.[a-z0-9]+$/i, '')) : `${stamp(now)}-${slug(prompt)}`;
        const file = saveInto(root, base, data, afterPin);
        const st = { size: data.length };
        const notes = [];
        if (size && size !== 'square') notes.push('The picture model on this computer keeps the picture\'s own shape, so size was ignored.');
        if (waitedS > 0) notes.push(`(waited ${waitedS} s for the picture model)`);
        log(`[image] ${agentName}: local/local edit ${st.size} bytes in ${ms} ms -> ${file}`);
        const alt = prompt.replace(/[\[\]\n]/g, ' ').slice(0, 120);
        return { path: file, markdown: `![${alt}](${file})`, provider: 'local', model: 'local', bytes: st.size, ms, note: notes.join(' ') || null, edited: true, ...(seedUsed != null ? { seed: seedUsed, seedReported } : {}) };
      }
      } finally { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} if (!recordKept) removeRecord(recordFile); }
    } finally { if (!held) releaseOnce(); }
  }

  async function generate({ agentName, root, extraRoots = [], prompt, provider, quality, size = 'square', reference = null, mask = null, seed, filename = null, memberOwned = false, localTimeoutMs, localKillAfterMs, localGraceMs, groupGoneCheck, beforeSave, afterPin, log = () => {} } = {}) {
    const p = String(prompt || '').trim();
    if (!p) throw new ImageGenError('prompt is required');
    if (p.length > MAX_PROMPT) throw new ImageGenError(`prompt is too long (max ${MAX_PROMPT} characters)`);
    const sz = String(size || 'square').toLowerCase();
    if (!SIZES[sz]) throw new ImageGenError(`size must be one of ${Object.keys(SIZES).join(', ')}`);
    if (!root) throw new ImageGenError('No Files folder for this agent.');
    seed = normalizeSeed(seed);
    // which vendor: the caller's choice; with a reference and no choice, the owner's edit default, then the general default
    let wanted = String(provider || (reference ? (getSetting('imageEditProvider') || getSetting('imageProvider')) : getSetting('imageProvider')) || 'google').toLowerCase();
    // never a cloud service on its own: a default that points at local uses local, with local's plain errors
    if (wanted === 'local') {
      try { return await generateLocal({ agentName, root, extraRoots, prompt: p, size: sz, reference, mask, seed, filename, memberOwned, localTimeoutMs, localKillAfterMs, localGraceMs, groupGoneCheck, beforeSave, afterPin, log }); }
      catch (e) {
        if (!provider && e instanceof ImageGenError && (e.status === 503 || e.status === 403)) throw new ImageGenError(`${e.message} To use a cloud service for this picture instead, pass provider google or openai.`, e.status);
        throw e;
      }
    }
    const chosen = pick({ provider: wanted, quality });
    const capText = spendRefusal({ provider: chosen.provider, model: `${chosen.provider}/${chosen.model}`, agent: agentName });   // monthly spending cap: a picture is a pay-per-use call
    if (capText) throw new ImageGenError(capText, 402);
    const ref = readReference(reference, [root, ...extraRoots].filter(r => typeof r === 'string' && r).map(r => path.resolve(r)));
    // A person with the switch: only a model with a known price, only under their own monthly limit (what is on its way counts), and every picture is booked.
    // No fallback to another model or vendor happens in this file: one request per call, for exactly the model checked here.
    const modelId = `${chosen.provider}/${chosen.model}`;
    let hold = null;   // { who, price }
    {
      let who = null; try { who = personOf(agentName) || null; } catch { who = 'unreadable'; }
      if (who === 'unreadable') throw new ImageGenError('Your Maestro could not check whose agent this is, so no picture that costs money was made.', 402);
      if (who) {
        const price = priceOf(modelId);
        if (price == null) throw new ImageGenError('The price of that picture model is not known, so your monthly limit could not be kept. Choose another picture model.', 402);
        let why; try { why = personRefusal(agentName, modelId); } catch { why = 'Your Maestro could not check your monthly limit, so no picture that costs money was made.'; }
        if (!why) {
          // synchronous from here to the reservation: two pictures at the same time cannot both pass on the last cents
          let b; try { b = personBudget(who); } catch { b = null; }
          if (!b || !Number.isFinite(b.spentUsd) || !Number.isFinite(Number(b.limitUsd))) why = 'Your Maestro could not read what you have spent this month, so no picture that costs money was made.';
          else if (b.spentUsd + price > Number(b.limitUsd) + 1e-9) why = `This picture could go over your monthly limit of $${Number(b.limitUsd).toFixed(2)} for models that cost money (work still running counts too). Ask an admin to raise the limit.`;
        }
        if (why) throw new ImageGenError(why, 402);
        hold = { key: {}, price };
        reserve(hold.key, agentName, price);
      }
    }
    const t0 = now();
    let out;
    try {
      out = chosen.provider === 'google' ? await google({ ...chosen, prompt: p, size: sz, ref }) : await openai({ ...chosen, prompt: p, size: sz, ref });
    } finally {
      if (hold) {
        // booked after a picture and after a failed call too (the vendor may bill it); the reservation is let go only after the booking
        try { book({ agent: agentName, origin: 'image', model: modelId, costUsd: hold.price, costSource: 'worst-case', durationMs: now() - t0, ok: !!out }); }
        catch (e) { try { log(`[image] ${agentName}: could not book the picture: ${reasonLine(e && e.message)}`); } catch {} }
        release(hold.key);
      }
    }
    const ms = now() - t0;
    const ext = out.mime === 'image/jpeg' ? '.jpg' : out.mime === 'image/webp' ? '.webp' : '.png';
    const dir = path.join(path.resolve(root), 'images');
    fs.mkdirSync(dir, { recursive: true });
    const base = filename ? slug(String(filename).replace(/\.[a-z0-9]+$/i, '')) : `${stamp(now)}-${slug(p)}`;
    let file = path.join(dir, base + ext); let n = 2;
    while (fs.existsSync(file)) file = path.join(dir, `${base}-${n++}${ext}`);
    fs.writeFileSync(file, out.buffer);
    log(`[image] ${agentName}: ${chosen.provider}/${chosen.model} ${ref ? 'edit' : 'generate'} ${out.buffer.length} bytes in ${ms} ms -> ${file}`);
    const alt = p.replace(/[\[\]\n]/g, ' ').slice(0, 120);
    const note = seed !== undefined ? [out.note, 'seed applies to the picture model on this computer only, so it was ignored.'].filter(Boolean).join(' ') : out.note;
    return { path: file, markdown: `![${alt}](${file})`, provider: chosen.provider, model: chosen.model, bytes: out.buffer.length, ms, note, edited: !!ref };
  }

  return { generate, models, providers: PROVIDERS.slice(), sizes: Object.keys(SIZES) };
}

/** The reply the agent gets: the markdown line to paste, plus where the file is. */
function describe(r) {
  if (r.provider === 'local') {
    const seedLine = !Number.isInteger(r.seed) ? '' : r.seedReported ? `\nSeed used: ${r.seed} (pass seed ${r.seed} to get the same result again).` : `\nSeed given: ${r.seed} (the picture model did not confirm it).`;
    return `Picture edited with the picture model on this computer in ${(r.ms / 1000).toFixed(1)} s, ${Math.round(r.bytes / 1024)} KB, saved to your Files folder at ${r.path}.\nTo show it in your reply, put this line in your answer on its own line:\n${r.markdown}${seedLine}${r.note ? `\n${String(r.note).slice(0, 400)}` : ''}`;
  }
  return `Image made with ${r.provider} (${r.model}) in ${(r.ms / 1000).toFixed(1)} s, ${Math.round(r.bytes / 1024)} KB, saved to your Files folder at ${r.path}.\nTo show it in your reply, put this line in your answer on its own line:\n${r.markdown}${r.note ? `\n(model note: ${String(r.note).slice(0, 300)})` : ''}`;
}

// Parse one /proc/<pid>/stat line: { pgrp, state } (after the last ')' since comm may hold spaces and parentheses), or null.
function _statGroupState(line) {
  const s = String(line || ''); const i = s.lastIndexOf(')');
  if (i < 0) return null;
  const f = s.slice(i + 1).trim().split(/\s+/);   // f[0]=state (field 3), f[1]=ppid, f[2]=pgrp (field 5)
  const pgrp = Number(f[2]);
  if (!f[0] || !Number.isInteger(pgrp)) return null;
  return { state: f[0], pgrp };
}

// Count the /proc entries whose process group is pgid: { live, dead, unreadable }, or null when /proc cannot be listed.
// An entry that cannot be read counts as unknown only when it belongs to the hub's own user: the program the hub starts
// runs as that user, so another user's process (hidden by a hidepid mount, say) cannot be in its group and must not hold
// the queue. A vanished entry (stat fails) is skipped.
function ownEntry(nm, uid) {
  if (uid == null) return true;   // no getuid (not Linux): count it, as before
  try { return fs.statSync('/proc/' + nm).uid === uid; }
  catch (e) { return !(e && (e.code === 'ENOENT' || e.code === 'ESRCH')); }   // only a vanished entry is skipped; any other error stays unknown
}
function scanGroup(pgid, uid = typeof process.getuid === 'function' ? process.getuid() : null) {
  let names; try { names = fs.readdirSync('/proc'); } catch { return null; }
  const c = { live: 0, dead: 0, unreadable: 0 };
  for (const nm of names) {
    if (!/^\d+$/.test(nm)) continue;
    let line; try { line = fs.readFileSync('/proc/' + nm + '/stat', 'utf8'); }
    catch { if (ownEntry(nm, uid)) c.unreadable++; continue; }   // our own entry, not readable: unknown, so never counted as gone
    const st = _statGroupState(line);
    if (!st) { if (ownEntry(nm, uid)) c.unreadable++; continue; }
    if (st.pgrp !== pgid) continue;
    if (st.state === 'Z' || st.state === 'X') c.dead++; else c.live++;
  }
  return c;
}

// Is the process group surely gone? Only when kill(-pgid, 0) says ESRCH, or two scans at least 200 ms apart both show
// only zombies/dead members (and nothing unreadable). Anything else is "not gone". `state` holds the first zombie-only sighting.
const ZOMBIE_RECHECK_MS = 200;
function _groupGoneDecision(pgid, { scan, kill, now }, state = {}) {
  try { kill(pgid); } catch (e) { if (e && e.code === 'ESRCH') { state.zombieAt = null; return true; } }
  let s; try { s = scan(pgid); } catch { s = null; }
  if (!s || s.live > 0 || s.unreadable > 0 || !(s.dead > 0)) { state.zombieAt = null; return false; }
  const t = now();
  if (state.zombieAt == null) { state.zombieAt = t; return false; }
  if (t - state.zombieAt >= ZOMBIE_RECHECK_MS - 5) return true;   // 5 ms of timer slack
  return false;
}

let shared = null;
function getImageGen(opts) { if (!shared) shared = createImageGen(opts); return shared; }

module.exports = { stopLocalJobs, cleanupLocalLeftovers, defaultWorkParent, _normalizeSeed: normalizeSeed, _statGroupState, _groupGoneDecision, _groupGoneSyncWith, defaultJobsDir, _ownEntry: ownEntry, createImageGen, getImageGen, describe, ImageGenError, localQueueState, DEFAULT_MODELS, SIZES };
