'use strict';

// lib/voice/engine.js: installs, describes and removes the local speech engine (sherpa-onnx + models + browser files).
//
// Everything lives under one folder (default <app>/data/voice):
//   node_modules/sherpa-onnx-node, node_modules/sherpa-onnx-<platform>-<arch>   the addon (npm tarballs, no npm install)
//   models/<id>/                                                                speech models
//   web/                                                                        the six files the browser speech detector needs
//   state.json                                                                  the speed-check choice
//   .done/<id>.json                                                             one marker per finished item (sha256 it was installed from)
//   downloads/*.part                                                            in-flight downloads (deleted on mismatch)
// Nothing here loads the addon: that happens in lib/voice/worker.js, in a child process.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const defaultManifest = require('./manifest');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'voice');
const MIN_FREE_BYTES_FOR_SMALL = 2 * 1024 * 1024 * 1024;
const STALL_MS = 60000;   // a download that sends nothing for this long is abandoned
const DOWNLOAD_DEADLINE_MS = 20 * 60 * 1000;   // and one that is still going after this long, whatever it sends
const CHECK_MS = 60000;   // the working check after an install may take this long

/** Why an install failed, in a word a page can show without paths: network | disk | damaged | changed | unusable | other (null without an error). 'changed' is only ever set by download(), 'unusable' (the file arrived but could not be loaded) only by runCheck(), both as error.reason. */
function failReasonOf(error) {
  const e = String(error || '');
  if (!e) return null;
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network|socket|timed? ?out|deadline/i.test(e)) return 'network';
  if (/ENOSPC|no space/i.test(e)) return 'disk';
  if (/sha256|checksum|mismatch|corrupt/i.test(e)) return 'damaged';
  return 'other';
}

/** Of the failures of one run: the one that tells the reason. First one that keeps the ordinary back-off (neither 'changed' nor 'unusable'), else 'unusable', else 'changed'. */
function reasonOfError(e) { return (e && e.reason) || failReasonOf(e && e.message); }
const reasonRank = (r) => (r === 'changed' ? 2 : (r === 'unusable' ? 1 : 0));
const byRank = (list, reasonOf) => list.slice().sort((a, b) => reasonRank(reasonOf(a)) - reasonRank(reasonOf(b)))[0];   // a stable sort: the first of the best rank
function pickFailure(list) { return byRank(list, reasonOfError); }
const CHANGED_WORDS = 'the file changed at its publisher; an update of My Maestro is needed; it is checked again once a day';

function defaultSpawnTar(args) {
  return new Promise((resolve) => {
    let err = '';
    let p;
    try { p = spawn('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return resolve({ status: 127, stderr: e.message }); }
    p.stderr.on('data', (c) => { if (err.length < 4000) err += c; });
    p.on('error', (e) => resolve({ status: 127, stderr: e.message }));
    p.on('close', (code) => resolve({ status: code, stderr: err }));
  });
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }

function createVoiceEngine(opts = {}) {
  const dir = opts.dir || DEFAULT_DIR;
  const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const spawnTar = opts.spawnTar || defaultSpawnTar;
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const M = opts.manifest || defaultManifest;
  const sys = Object.assign({ cores: () => os.cpus().length || 1, freemem: () => os.freemem() }, opts.sys || {});
  const isEnabled = opts.isEnabled || (() => false);
  const enabledKnown = typeof opts.isEnabled === 'function';   // without an isEnabled (tests, plain callers) the engine does not stop an install for a missing switch
  const deadlineMs = opts.downloadDeadlineMs || DOWNLOAD_DEADLINE_MS;
  // The working check: after an install this process ran, one short local text-to-speech request (opts.check, an async function
  // that throws when voice does not work; routes.js builds it from the client). Not given: no check (tests, and every caller that has no client).
  const checkFn = typeof opts.check === 'function' ? opts.check : null;
  const checkMs = opts.checkTimeoutMs || CHECK_MS;

  const paths = {
    dir, nodeModules: path.join(dir, 'node_modules'), models: path.join(dir, 'models'), web: path.join(dir, 'web'),
    downloads: path.join(dir, 'downloads'), done: path.join(dir, '.done'), state: path.join(dir, 'state.json'),
    worker: path.join(__dirname, 'worker.js'),
    model: (id) => path.join(dir, 'models', id),
  };

  const platformPkg = M.platformPackage(platform, arch);
  const platformSupported = !!platformPkg;

  const prog = { installing: false, step: '', bytesDone: 0, bytesTotal: 0, error: '', errorReason: null };
  let installPromise = null;
  let checkError = '';     // the working check failed: voice is not ready until a later install and check succeeds
  let checking = false;    // the working check is running (not ready yet)
  let activeDownload = null;   // the AbortController of the fetch running now (disable aborts it)
  function cancelDownload() { if (activeDownload) activeDownload.abort(); }
  function setCheckError(msg) { checkError = msg ? String(msg).slice(0, 300) : ''; }

  // ── state ──
  function readState() { try { return JSON.parse(fs.readFileSync(paths.state, 'utf8')) || {}; } catch { return {}; } }
  function writeState(s) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = paths.state + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
    fs.renameSync(tmp, paths.state);
  }

  // ── items: what the install fetches ──
  // item = { id, label, kind: 'npm'|'model'|'web', def, target(s), bytes, sha256 }
  // good = the accepted { bytes, sha256 } pairs: the current pin first, then def.alsoGood (earlier archives of the same files).
  function goodOf(d) { return [{ bytes: d.bytes, sha256: d.sha256 }, ...(Array.isArray(d.alsoGood) ? d.alsoGood.map(g => ({ bytes: g.bytes, sha256: g.sha256 })) : [])]; }
  function npmItem(name) { const d = M.NODE_PACKAGES[name]; return { id: `npm:${name}`, label: name === 'sherpa-onnx-node' ? 'speech engine' : 'speech engine (this platform)', kind: 'npm', def: d, bytes: d.bytes, sha256: d.sha256, good: goodOf(d) }; }
  function modelItem(id) { const d = M.MODELS[id]; return { id: `model:${id}`, label: d.label || id, kind: 'model', def: d, bytes: d.bytes, sha256: d.sha256, good: goodOf(d), optional: !!d.optional }; }
  function webItems() { return Object.values(M.WEB_PACKAGES).map(d => ({ id: `web:${d.id}`, label: 'browser speech detector', kind: 'web', def: d, bytes: d.bytes, sha256: d.sha256, good: goodOf(d) })); }

  /** The items a given choice needs. */
  function plan(choice) {
    const items = [npmItem('sherpa-onnx-node')];
    if (platformPkg) items.push(npmItem(platformPkg));
    items.push(modelItem(`whisper-${choice.sttModel}`));
    // Voices: Kokoro tier = Kokoro + both Piper voices; light tier (fewer than 4 cores) = the two Piper voices only.
    if (choice.tts === 'kokoro') items.push(modelItem('kokoro-multi-lang-v1_0'));
    items.push(modelItem('piper-en_GB-alba-medium'), modelItem('piper-en_US-lessac-medium'));
    items.push(...webItems());
    items.push(modelItem('silero-vad'));
    return items;
  }

  function markerFile(item) { return path.join(paths.done, item.id.replace(/[^A-Za-z0-9._-]/g, '_') + '.json'); }
  function isDone(item) {
    try { const m = JSON.parse(fs.readFileSync(markerFile(item), 'utf8')); if (!item.good.some(g => g.sha256 === m.sha256)) return false; } catch { return false; }
    if (item.kind === 'npm') return fs.existsSync(path.join(paths.nodeModules, item.def.name, 'package.json'));
    if (item.kind === 'model') return fs.existsSync(paths.model(item.def.id));
    if (item.kind === 'web') return Object.entries(M.WEB_FILES).filter(([, f]) => f.pkg === item.def.id).every(([n]) => fs.existsSync(path.join(paths.web, n)));
    return false;
  }
  function markDone(item, sha256) { fs.mkdirSync(paths.done, { recursive: true }); fs.writeFileSync(markerFile(item), JSON.stringify({ sha256: sha256 || item.sha256, at: now() })); }

  // ── status ──
  /**
   * A voice model that is on disk but not used: it arrived beside a working stand-in and is not checked yet, or it could not be
   * loaded. state.pending['model:<id>'] = { reason, check: true }. A held model is stood in for exactly like a missing one.
   */
  function isHeld(item, st = readState()) {
    if (item.kind !== 'model' || item.def.kind !== 'tts') return false;
    const p = pendingOf(st)[item.id];
    return !!p && p.check === true && isDone(item);
  }
  /** The voice models (M.VOICES order) that are installed, held or not. */
  function voiceModels() { return [...new Set(M.VOICES.map(v => v.model))].filter(m => isDone(modelItem(m))); }
  const heldModels = () => { const st = readState(); return voiceModels().filter(m => isHeld(modelItem(m), st)); };
  function installedVoices() {
    const st = readState();
    return M.VOICES.filter(v => { const it = modelItem(v.model); return isDone(it) && !isHeld(it, st); }).map(v => ({ id: v.id, label: v.label, engine: v.engine, accent: v.accent }));
  }
  /** Items that may be stood in for: every tts model, and whisper-small.en (whisper-tiny.en stands in for it). */
  function canStandIn(item) { return (item.kind === 'model' && item.def.kind === 'tts') || item.id === 'model:whisper-small.en'; }
  function pendingOf(st) { return st && st.pending && typeof st.pending === 'object' ? st.pending : {}; }
  const standInVoiceOf = (id, ids) => (M.standInVoice || defaultManifest.standInVoice)(id, ids);
  /** The default voice in use: the chosen one when its model is installed (or no voice is installed yet), else an installed voice of the same accent, else any. */
  function defaultVoiceOf(chosenVoice) {
    const ids = installedVoices().map(v => v.id);
    if (!ids.length || ids.includes(chosenVoice)) return chosenVoice;
    return standInVoiceOf(chosenVoice, ids) || ids[0];
  }
  function chosen() {
    const st = readState(); const c = st.choice || {};
    return { sttModel: c.sttModel || M.DEFAULT_STT, tts: c.tts || 'kokoro', defaultVoice: c.defaultVoice || M.DEFAULT_VOICE };
  }
  function status() {
    const st = readState();
    const c = chosen();
    let ready = false;
    let downloadBytes = 0;
    const pend = pendingOf(st);
    const items = platformSupported ? plan(c) : [];
    const onDisk = new Set(items.filter(isDone).map(i => i.id));
    const doneIds = new Set(items.filter(i => onDisk.has(i.id) && !isHeld(i, st)).map(i => i.id));   // in use: a held voice counts as missing
    const ttsStands = () => installedVoices().length > 0;
    const smallStandsIn = doneIds.has('model:whisper-small.en') ? false : !!pend['model:whisper-small.en'] && isDone(modelItem('whisper-tiny.en'));
    if (platformSupported && st.choice) {
      ready = items.filter(i => !i.optional && !doneIds.has(i.id)).every(i => !!pend[i.id] && canStandIn(i) && (i.id === 'model:whisper-small.en' ? isDone(modelItem('whisper-tiny.en')) : ttsStands()));
    }
    if (platformSupported) downloadBytes = ready ? 0 : items.filter(i => !onDisk.has(i.id)).reduce((n, i) => n + (i.bytes || 0), 0);
    if (ready && (checking || checkError || st.verifyPending === true)) ready = false;   // the files are there but voice has not been shown to work (verifyPending is kept in state.json, so it survives a restart)
    const progress = prog.bytesTotal > 0 ? Math.min(1, prog.bytesDone / prog.bytesTotal) : (ready ? 1 : 0);
    const error = checkError ? `voice engines did not start: ${checkError}` : prog.error;
    // Something is stood in for (only while ready): which kind of voice is missing, whether small.en is, and why (a word, no files or paths).
    let fallback = null;
    if (ready) {
      const missing = items.filter(i => !doneIds.has(i.id) && canStandIn(i) && pend[i.id]);
      const missingTts = new Set(missing.filter(i => i.id !== 'model:whisper-small.en').map(i => i.def.id));
      const chosenModel = (M.VOICES.find(v => v.id === c.defaultVoice) || {}).model;
      const voice = missingTts.size === 0 ? '' : (missingTts.has(chosenModel) ? 'default' : 'other');
      if (voice || smallStandsIn) {
        const reasons = missing.map(i => (pend[i.id] && pend[i.id].reason) || 'other');
        fallback = { voice, stt: smallStandsIn, reason: byRank(reasons, r => r) };
      }
    }
    return {
      enabled: !!isEnabled(),
      ready,
      optionalRetry: st.optionalRetry === true,   // an optional download failed: voice may be ready, but the install is retried
      installing: prog.installing,
      step: prog.installing ? prog.step : (ready ? 'ready' : ''),
      progress: prog.installing ? progress : (ready ? 1 : 0),
      bytesDone: prog.bytesDone, bytesTotal: prog.bytesTotal,   // extra detail for a progress bar; the keys below are the stable shape
      downloadBytes,   // what is still to download for the current choice (0 when ready)
      error,
      failReason: error ? (checkError ? 'other' : (prog.errorReason || failReasonOf(error))) : null,   // safe for members: a word, no paths
      platformSupported,
      stt: { engine: 'local', model: smallStandsIn ? 'tiny.en' : c.sttModel, chosen: c.sttModel },
      tts: { engine: 'local', defaultVoice: defaultVoiceOf(c.defaultVoice), chosenVoice: c.defaultVoice },
      voices: ready ? installedVoices() : [],
      fallback,
    };
  }

  /**
   * Whether any earlier install is on disk: the state record (a choice or an install started) or any done marker, even an old one
   * that a newer app must refresh. Read-only and cheap (one stat, one directory listing); false when nothing is there. Never throws.
   */
  function hasAnyInstall() {
    try {
      if (fs.existsSync(paths.state)) return true;
      return fs.readdirSync(paths.done).length > 0;
    } catch { return false; }
  }

  // ── speed check ──
  /** cores >= 8 and free RAM >= 2 GB -> small.en (else tiny.en); cores >= 4 -> Kokoro (else Piper). Recorded in state.json. */
  function speedCheck(over = {}) {
    const cores = Number(over.cores) || sys.cores();
    const freeMem = over.freeMem !== undefined ? Number(over.freeMem) : sys.freemem();
    const sttModel = cores >= 8 && freeMem >= MIN_FREE_BYTES_FOR_SMALL ? 'small.en' : 'tiny.en';
    const tts = cores >= 4 ? 'kokoro' : 'piper';
    const defaultVoice = tts === 'kokoro' ? 'af_heart' : 'lessac';
    const result = { cores, freeMemMb: Math.round(freeMem / 1048576), sttModel, tts, defaultVoice, at: now() };
    const st = readState(); st.choice = result; writeState(st);
    return result;
  }

  // ── download + verify ──
  async function download(item, onBytes) {
    fs.mkdirSync(paths.downloads, { recursive: true });
    const name = (item.def.fileName || path.basename(new URL(item.def.url).pathname)) || 'download';
    const part = path.join(paths.downloads, name + '.part');
    const ac = new AbortController();
    activeDownload = ac;
    let timer = null, deadline = null, why = '';
    const poke = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { why = 'stall'; ac.abort(); }, STALL_MS); if (timer.unref) timer.unref(); };
    poke();
    deadline = setTimeout(() => { why = 'deadline'; ac.abort(); }, deadlineMs);   // overall limit per file, besides the inactivity one
    if (deadline.unref) deadline.unref();
    const hash = crypto.createHash('sha256');
    let fd = null, got = 0;
    const maxBytes = Math.max(...item.good.map(g => g.bytes || 0));   // the largest accepted size; a file bigger than every pair is refused at once
    const pinBytes = item.good[0].bytes;
    let html = false;   // a web page (the login page of a hotel network) is never "the publisher changed the file"
    const changedError = (head, received, digest) => {
      const e = new Error(`download ${item.label}: ${head}${CHANGED_WORDS} (expected ${pinBytes} bytes, received ${received}${digest ? `; sha256 expected ${item.good[0].sha256}, received ${digest}` : ''})`);
      e.reason = html ? 'damaged' : 'changed';
      if (!html) log(`[voice] ${item.id}: ${e.message}`);
      return e;
    };
    try {
      const res = await fetchImpl(item.def.url, { redirect: 'follow', signal: ac.signal });
      if (!res || !res.ok) throw new Error(`download ${item.label}: HTTP ${res ? res.status : 'no response'}`);
      const hdr = (n) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(n) : null);
      html = /text\/html/i.test(String(hdr('content-type') || ''));
      const declared = Number(hdr('content-length'));
      if (!html && Number.isFinite(declared) && declared > 0 && !hdr('content-encoding') && item.good.every(g => g.bytes > 0) && !item.good.some(g => g.bytes === declared)) {
        try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
        why = 'size';
        throw changedError('checksum mismatch: ', declared, '');   // nothing was read
      }
      fd = fs.openSync(part, 'w', 0o600);
      const write = (buf) => {
        got += buf.length;
        if (maxBytes > 0 && got > maxBytes) { why = 'size'; ac.abort(); throw changedError(`more data than expected (${maxBytes} bytes); discarded. `, `more than ${maxBytes}`, ''); }
        hash.update(buf);
        for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);   // writeSync may take only part of it
        onBytes(buf.length); poke();
      };
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; write(Buffer.from(value.buffer, value.byteOffset, value.byteLength)); }
      } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of res.body) write(Buffer.from(chunk));
      } else {
        write(Buffer.from(await res.arrayBuffer()));
      }
      fs.closeSync(fd); fd = null;
      const digest = hash.digest('hex');
      // one pair must match both the digest and the byte count (a pair whose bytes is not > 0 matches on the digest alone)
      if (!item.good.some(g => g.sha256 === digest && (!(g.bytes > 0) || g.bytes === got))) {
        rmrf(part);
        // the first refusal of a digest is "damaged" (a bad transfer); the same digest again is a file that really is different: "changed"
        const st = readState();
        const again = !html && st.refused && st.refused[item.id] === digest;
        if (!html) { if (!st.refused || typeof st.refused !== 'object') st.refused = {}; st.refused[item.id] = digest; writeState(st); }
        if (again) throw changedError('checksum mismatch: ', got, digest);
        throw Object.assign(new Error(`checksum mismatch for ${item.label}: download discarded`), { reason: 'damaged' });
      }
      return { part, sha256: digest };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      rmrf(part);
      if (ac.signal.aborted && !why) {   // aborted by cancelDownload(): voice was turned off
        throw Object.assign(new Error('voice was turned off'), { code: 'voice_off' });
      }
      if (e && e.name === 'AbortError') {
        if (why === 'deadline') throw new Error(`download ${item.label}: took longer than ${Math.round(deadlineMs / 60000)} minutes`);
        throw new Error(`download ${item.label}: stalled (no data for ${STALL_MS / 1000} s)`);
      }
      throw e;
    } finally {
      if (activeDownload === ac) activeDownload = null;
      if (timer) clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
    }
  }

  async function untar(archive, destTmp, extra) {
    rmrf(destTmp); fs.mkdirSync(destTmp, { recursive: true });
    const r = await spawnTar(['-xf', archive, '-C', destTmp, ...extra]);
    if (!r || r.status !== 0) {
      rmrf(destTmp);
      const err = ((r && r.stderr) || '').trim();
      if (/bzip2/i.test(err)) throw new Error('Voice setup needs the bzip2 program on this computer (on Ubuntu: sudo apt install bzip2).');
      throw new Error(`extract failed: ${err || 'tar exited ' + (r && r.status)}`);
    }
  }
  function swapIn(tmp, target) { rmrf(target); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.renameSync(tmp, target); }
  function sha256Of(p) { const h = crypto.createHash('sha256'); h.update(fs.readFileSync(p)); return h.digest('hex'); }

  async function installItem(item, onBytes, checkLater) {
    prog.step = `Downloading ${item.label}`;
    const { part: archive, sha256: gotSha } = await download(item, onBytes);
    prog.step = `Unpacking ${item.label}`;
    try {
      if (item.kind === 'npm') {
        const tmp = path.join(paths.nodeModules, `.${item.def.name}.tmp`);
        fs.mkdirSync(paths.nodeModules, { recursive: true });
        await untar(archive, tmp, ['--strip-components=1']);
        swapIn(tmp, path.join(paths.nodeModules, item.def.name));
      } else if (item.kind === 'model') {
        const d = item.def; const target = paths.model(d.id); const tmp = target + '.tmp';
        if (d.format === 'file') {
          rmrf(tmp); fs.mkdirSync(tmp, { recursive: true });
          fs.copyFileSync(archive, path.join(tmp, d.fileName));
        } else {
          await untar(archive, tmp, ['--strip-components=1', ...d.files.map(f => `${d.top}/${f}`)]);
        }
        for (const f of Object.values(d.used || {})) if (!fs.existsSync(path.join(tmp, f))) { rmrf(tmp); throw new Error(`${d.id}: expected file ${f} is missing from the archive`); }
        swapIn(tmp, target);
      } else if (item.kind === 'web') {
        const mine = Object.entries(M.WEB_FILES).filter(([, f]) => f.pkg === item.def.id);
        const tmp = path.join(paths.dir, `.web-${item.def.id}.tmp`);
        await untar(archive, tmp, mine.map(([, f]) => f.member));
        fs.mkdirSync(paths.web, { recursive: true });
        for (const [fname, f] of mine) {
          const src = path.join(tmp, f.member);
          if (!fs.existsSync(src)) { rmrf(tmp); throw new Error(`${fname} is missing from ${item.def.id}`); }
          if (sha256Of(src) !== f.sha256) { rmrf(tmp); throw new Error(`checksum mismatch for ${fname}: discarded`); }
          fs.copyFileSync(src, path.join(paths.web, fname));
        }
        rmrf(tmp);
      }
    } finally { rmrf(archive); }
    // Written before the done marker, so a restart right after it still checks the file. A voice that arrives beside a working
    // stand-in is held until it has been loaded once; any other file sets checkAfter (runInstall turns it into verifyPending).
    const hold = checkLater && item.kind === 'model' && item.def.kind === 'tts';
    if (hold) {
      const s = readState(); if (!s.pending || typeof s.pending !== 'object') s.pending = {};
      s.pending[item.id] = { reason: (s.pending[item.id] && s.pending[item.id].reason) || 'other', check: true };
      writeState(s);
    } else if (checkLater && !item.optional) { const s = readState(); if (s.checkAfter !== true) { s.checkAfter = true; writeState(s); } }
    markDone(item, gotSha);
    const st = readState(); let touched = false;
    for (const k of hold ? ['refused'] : ['pending', 'refused']) if (st[k] && st[k][item.id] !== undefined) { delete st[k][item.id]; if (!Object.keys(st[k]).length) delete st[k]; touched = true; }
    if (touched) writeState(st);   // an install that never failed writes nothing
    log(`[voice] installed ${item.id}`);
  }

  /** A turned-off install is not a failure: stop with code 'voice_off' (install() keeps no error for it). */
  function stopIfOff() {
    if (enabledKnown && !isEnabled()) { const e = new Error('voice was turned off'); e.code = 'voice_off'; throw e; }
  }

  async function runInstall(want) {
    const prev = readState().choice;
    const c = prev && prev.sttModel && prev.tts ? prev : speedCheck();   // a recorded choice stands; speedCheck() re-measures on request
    if (want && M.STT_MODELS.includes(want)) { const st = readState(); st.choice.sttModel = want; writeState(st); c.sttModel = want; }
    const todo = plan(c).filter(i => !isDone(i));
    prog.bytesDone = 0; prog.bytesTotal = todo.reduce((n, i) => n + (i.bytes || 0), 0);
    // Before the first required download the flag is written to state.json: not ready until the working check passes, across restarts.
    // Not when voice already works with a stand-in: trying the missing file again (once a day, say) must not switch voice off meanwhile.
    const worked = status().ready;
    if (checkFn && !worked && todo.some(i => !i.optional)) {
      const state = readState();
      state.verifyPending = true;
      writeState(state);
    }
    const failures = [];          // every file that failed in this run, in order
    const standFailures = [];     // the ones that can be stood in for
    const queue = [...todo];
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      stopIfOff();
      try {
        await installItem(item, (n) => { prog.bytesDone += n; }, !!checkFn && worked);
      } catch (e) {
        if (e && e.code === 'voice_off') throw e;
        if (item.optional) { failures.push(e); continue; }   // an optional item failing does not stop the check; it is thrown afterwards so the back-off retries it
        if (!canStandIn(item)) throw e;
        // One bad file costs only itself: noted in state.json (tried again at every retry), the install goes on.
        const reason = reasonOfError(e);
        const st = readState(); if (!st.pending || typeof st.pending !== 'object') st.pending = {}; st.pending[item.id] = { reason }; writeState(st);
        log(`[voice] ${item.id} could not be installed (${reason}); going on without it: ${e && e.message}`);
        failures.push(e); standFailures.push(e);
        const tiny = modelItem('whisper-tiny.en');
        if (item.id === 'model:whisper-small.en' && !isDone(tiny) && !queue.some(q => q.id === tiny.id)) { queue.push(tiny); prog.bytesTotal += tiny.bytes || 0; }
      }
    }
    if (standFailures.length) {
      const sttOk = isDone(modelItem(`whisper-${c.sttModel}`)) || isDone(modelItem('whisper-tiny.en'));
      if (!installedVoices().length || !sttOk) throw pickFailure(standFailures);
    }
    // optionalRetry: something is still to be had (a failed file or a held voice), so the install is tried again.
    const noteRetry = (st) => {
      const want = failures.length > 0 || heldModels().length > 0;
      if (want === (st.optionalRetry === true)) return false;
      if (want) st.optionalRetry = true; else delete st.optionalRetry;
      return true;
    };
    const latest = readState();
    let write = noteRetry(latest);   // before the check: a restart in between must check again
    if (latest.checkAfter) { delete latest.checkAfter; if (checkFn) latest.verifyPending = true; write = true; }   // a file arrived beside a working stand-in: checked now, or after a restart
    if (write) writeState(latest);
    prog.step = 'ready';
    // The working check: while the flag is set (a download this or an earlier run did, or a check left pending), a check failed, or a voice is held; a complete install without any of these is left alone.
    if (checkFn && (latest.verifyPending || checkError || heldModels().length)) {
      stopIfOff();
      failures.push(...await runCheck());
      const after = readState();
      if (noteRetry(after)) writeState(after);
      prog.step = 'ready';
    }
    if (failures.length) throw pickFailure(failures);
  }

  /** One short text-to-speech request with this voice, 60 s at most. null when it worked, else the error; a refusal because voice was switched off is thrown.
   *  inUse: voice works already, so people may be using it: a full queue or a wait behind them says nothing about this voice (thrown as voice_busy). */
  async function tryVoice(voiceId, inUse) {
    let timer = null;
    const late = new Error(`no answer within ${Math.round(checkMs / 1000)} s`);
    try {
      await Promise.race([
        Promise.resolve().then(() => checkFn(voiceId)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(late), checkMs); }),   // not unref'd: it lives at most 60 s and is cleared below
      ]);
      return null;
    } catch (e) {
      if (e && (e.code === 'voice_off' || e.code === 'voice_cancelled')) throw e;
      if (inUse && e && (e === late || e.code === 'voice_busy')) { late.code = 'voice_busy'; throw late; }
      return e || new Error('failed');
    } finally { if (timer) clearTimeout(timer); }
  }
  const causeOf = (e) => String((e && e.message) || e || 'failed');

  /**
   * The working check, one voice per voice model. While voice is not shown to work (verifyPending or a failed check) installed
   * voices are tried until one passes; every held voice is tried too. When one passes, the models that failed are held as
   * 'unusable' and the others go on; when none passes, checkError is set and nothing is marked. Returns the errors of the models
   * marked unusable. Writes nothing when voice was switched off meanwhile.
   */
  async function runCheck() {
    const proof = readState().verifyPending === true || !!checkError;
    checking = proof; prog.step = 'Checking that voice works';
    try {
      const defVoice = defaultVoiceOf(chosen().defaultVoice);
      const defModel = (M.VOICES.find(v => v.id === defVoice) || {}).model;
      const voiceOf = (m) => (m === defModel ? defVoice : M.VOICES.find(v => v.model === m).id);
      const models = voiceModels().sort((x, y) => (y === defModel) - (x === defModel));   // the default's first
      const heldNow = new Set(heldModels());
      const fresh = models.filter(m => !heldNow.has(m));
      const held = models.filter(m => heldNow.has(m));
      const tried = new Map();   // model -> null (it works) | its error
      const attempt = async (m) => { const err = await tryVoice(voiceOf(m), !proof); tried.set(m, err); return !err; };
      const firstThatWorks = async () => { for (const m of fresh) if (await attempt(m)) break; };
      if (proof) await firstThatWorks();
      for (const m of held) await attempt(m);
      const passed = () => [...tried.values()].some(err => !err);
      if (!proof && held.length && !passed()) await firstThatWorks();   // tells a bad voice from a broken engine

      const st = readState();
      if (!passed()) {
        const first = [...tried.values()][0];
        checkError = causeOf(first).slice(0, 300);
        st.verifyPending = true;
        writeState(st);
        log(`[voice] working check failed: ${checkError}`);
        return [];
      }
      delete st.verifyPending;
      checkError = '';
      const unusable = [];
      for (const [m, err] of tried) {
        const key = `model:${m}`;
        if (!err) { if (heldNow.has(m)) delete st.pending[key]; continue; }
        if (!st.pending || typeof st.pending !== 'object') st.pending = {};
        st.pending[key] = { reason: 'unusable', check: true };
        const e = new Error(`the voice file ${M.MODELS[m].label || m} arrived but could not be loaded: ${causeOf(err)}; it is tried again once a day`);
        e.reason = 'unusable';
        log(`[voice] ${e.message}`);
        unusable.push(e);
      }
      if (st.pending && !Object.keys(st.pending).length) delete st.pending;
      writeState(st);
      return unusable;
    } catch (e) {
      if (e && (e.code === 'voice_off' || e.code === 'voice_cancelled' || e.code === 'voice_busy')) return [];   // switched off meanwhile, or no turn for the check: nothing to report, a held voice stays held
      throw e;
    } finally { checking = false; }
  }

  /** install({ sttModel }): idempotent; a second call while one runs returns the same promise. Errors are kept in status().error. */
  function install({ sttModel } = {}) {
    if (!platformSupported) {
      prog.error = `voice is not supported on ${platform}-${arch}`;
      return Promise.reject(new Error(prog.error));
    }
    if (installPromise) return installPromise;
    prog.installing = true; prog.error = ''; prog.errorReason = null; prog.step = 'Starting'; prog.bytesDone = 0; prog.bytesTotal = 0;
    installPromise = runInstall(sttModel).then(
      () => { prog.installing = false; installPromise = null; return status(); },
      (e) => {
        prog.installing = false; installPromise = null;
        if (e && e.code === 'voice_off') { prog.step = ''; log('[voice] install stopped: voice was turned off'); throw e; }   // not a failure: status shows enabled false
        prog.error = e.message; prog.errorReason = e.reason || null; log(`[voice] install failed: ${e.message}`); throw e;
      },
    );
    return installPromise;
  }

  /** Removes every downloaded file. The caller stops the worker first. */
  function uninstall() {
    if (prog.installing) throw new Error('an install is running');
    for (const p of [paths.nodeModules, paths.models, paths.web, paths.downloads, paths.done, paths.state]) rmrf(p);
    prog.error = ''; prog.errorReason = null; prog.step = ''; prog.bytesDone = 0; prog.bytesTotal = 0; checkError = '';
    return status();
  }

  return { status, install, uninstall, speedCheck, paths, plan, isDone, setCheckError, cancelDownload, hasAnyInstall };
}

module.exports = { createVoiceEngine, failReasonOf, DEFAULT_DIR };
