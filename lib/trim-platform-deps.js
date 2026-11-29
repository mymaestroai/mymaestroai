'use strict';
/**
 * Drop the unused libc copy of the Claude client binary.
 *
 * @anthropic-ai/claude-agent-sdk lists one optional package per platform; npm on Linux installs BOTH the glibc package
 * (@anthropic-ai/claude-agent-sdk-linux-<arch>) and the musl one (...-linux-<arch>-musl), several hundred MB each, and
 * only one is ever used. The SDK picks (sdk.mjs T5 / RJe): preferMusl = linux && process.report.getReport() exists and
 * its header.glibcVersionRuntime is undefined; candidates [glibc, musl] (or [musl, glibc] when preferMusl), each
 * `<pkg>/claude` resolved FROM the SDK package (a copy nested in claude-agent-sdk/node_modules wins over the top level),
 * the first whose file exists is used.
 *
 * In each place a platform package can sit (<nm>/@anthropic-ai/ and <nm>/@anthropic-ai/claude-agent-sdk/node_modules/
 * @anthropic-ai/), the host's preferred candidate is kept and its libc twin of the SAME arch removed, only when the
 * preferred one's `claude` file exists there. Nothing else is ever touched: other arches, other packages, a non-Linux host.
 *
 * No dependencies outside node core: lib/git-sync loads it (guarded) from a copy run on its own during an update.
 * CLI: node lib/trim-platform-deps.js <install folder | node_modules folder>  (always exits 0)
 */
const fs = require('fs');
const path = require('path');

const SCOPE = '@anthropic-ai';
const BASE = 'claude-agent-sdk';

/** The C library the SDK will assume for this host: 'glibc' | 'musl' | null (not linux). The SDK's own test: with no
 *  process.report (or no getReport) it does not prefer musl; with a report whose header lacks glibcVersionRuntime it does.
 *  `report` is the getReport() result (null = no report); a process.report-like object (with getReport) is called. */
function hostLibc(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'linux') return null;
  let report;
  if (Object.prototype.hasOwnProperty.call(opts, 'report')) {
    report = opts.report;
    if (report && typeof report.getReport === 'function') report = report.getReport();
  } else {
    report = typeof (process.report && process.report.getReport) === 'function' ? process.report.getReport() : null;
  }
  const preferMusl = report != null && (report.header == null || report.header.glibcVersionRuntime === undefined);
  return preferMusl ? 'musl' : 'glibc';
}

/** The places an SDK platform package can sit, in the order the SDK resolves from (nested first). */
function places(nodeModulesDir) {
  return [
    path.join(nodeModulesDir, SCOPE, BASE, 'node_modules', SCOPE),
    path.join(nodeModulesDir, SCOPE),
  ];
}

const presentDefault = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

/**
 * What to keep and remove. -> { keep: <pkg dir the SDK will use> | null, remove: [<pkg dir>...], places: [{ dir, keep, remove }] }
 * A place whose preferred package lacks its `claude` file removes nothing (the SDK falls back to the twin there).
 */
function planTrim(nodeModulesDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const libc = Object.prototype.hasOwnProperty.call(opts, 'libc') ? opts.libc : hostLibc({ platform });
  const exists = opts.exists || fs.existsSync;   // the SDK's own test for the binary (follows links)
  const present = opts.present || presentDefault; // a twin folder is there (even as a dangling link)
  const out = { keep: null, remove: [], places: [] };
  if (platform !== 'linux' || (libc !== 'glibc' && libc !== 'musl') || !nodeModulesDir) return out;
  const glibcName = `${BASE}-linux-${arch}`;
  const muslName = `${BASE}-linux-${arch}-musl`;
  const [preferred, twin] = libc === 'musl' ? [muslName, glibcName] : [glibcName, muslName];
  for (const dir of places(nodeModulesDir)) {
    const keepDir = path.join(dir, preferred);
    const twinDir = path.join(dir, twin);
    if (!exists(path.join(keepDir, 'claude'))) continue;   // never remove anything when the kept candidate is missing
    const place = { dir, keep: keepDir, remove: present(twinDir) ? [twinDir] : [] };
    out.places.push(place);
    if (!out.keep) out.keep = keepDir;
    out.remove.push(...place.remove);
  }
  return out;
}

/** Bytes under a folder (links counted, not followed). Never throws. */
function sizeOf(p) {
  let total = 0;
  const walk = (q) => {
    let st;
    try { st = fs.lstatSync(q); } catch { return; }
    if (st.isDirectory()) { let names = []; try { names = fs.readdirSync(q); } catch { return; } for (const n of names) walk(path.join(q, n)); }
    else total += st.size;
  };
  walk(p);
  return total;
}

/** The node_modules folder for an install folder or a node_modules folder. */
function modulesDir(dir) {
  const d = path.resolve(String(dir));
  return path.basename(d) === 'node_modules' ? d : path.join(d, 'node_modules');
}

/**
 * Remove the unused libc twin. -> { removed: [names relative to node_modules], freedBytes, skipped: reason | null }.
 * Never throws. Logs one line: on a removal, or on a failure. Options (tests): platform, arch, libc, exists, rm, log.
 */
function trimPlatformDeps(dir, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : (m) => console.log(m);
  const say = (m) => { try { log(m); } catch { /* none */ } };
  const result = { removed: [], freedBytes: 0, skipped: null };
  try {
    if (!dir) { result.skipped = 'no folder given'; say(`[trim] could not remove the unused Claude client copy: ${result.skipped}`); return result; }
    const platform = opts.platform || process.platform;
    if (platform !== 'linux') { result.skipped = 'not a Linux computer'; return result; }
    const libc = Object.prototype.hasOwnProperty.call(opts, 'libc') ? opts.libc : hostLibc({ platform });
    const nm = modulesDir(dir);
    if (!presentDefault(nm)) { result.skipped = 'no node_modules folder'; return result; }
    const exists = opts.exists || fs.existsSync;
    const rm = opts.rm || ((p) => fs.rmSync(p, { recursive: true, force: true }));
    const real = opts.realpath || ((p) => fs.realpathSync(p));
    // Only this install's own tree: a node_modules, @anthropic-ai or SDK folder that is a link into another folder (a dev
    // checkout sharing a live install's packages, a tree shared with a container) is left alone entirely.
    const inside = (p, root) => p === root || p.startsWith(root + path.sep);
    const nmReal = real(nm);
    if (nmReal !== path.join(real(path.dirname(nm)), 'node_modules')) { result.skipped = 'node_modules is a link to another folder'; return result; }
    for (const sub of [path.join(nm, '@anthropic-ai'), path.join(nm, '@anthropic-ai', 'claude-agent-sdk')]) {
      let r; try { r = real(sub); } catch { continue; }
      if (r !== path.join(nmReal, path.relative(nm, sub))) { result.skipped = `${path.relative(nm, sub)} is a link to another folder`; return result; }
    }
    const plan = planTrim(nm, { platform, arch: opts.arch, libc, exists });
    // No links anywhere in what the trim reads or removes: each place, each kept package and its `claude`, and each twin must
    // be at its own real place under the real node_modules. Any link (a shared or nested scope, a kept binary pointing into a
    // twin in another place) and the whole trim is skipped, so the binary the SDK resolves can never be the one removed.
    const own = (p) => { let r; try { r = real(p); } catch { return false; } return r === path.join(nmReal, path.relative(nm, p)); };
    for (const place of plan.places) {
      for (const p of [place.dir, place.keep, path.join(place.keep, 'claude'), ...place.remove]) {
        if (!own(p)) { result.skipped = `${path.relative(nm, p)} is a link`; return result; }
      }
    }
    let freedLibc = null;
    for (const place of plan.places) {
      for (const target of place.remove) {
        // the final check: the copy the SDK will use is still there right before its twin goes
        if (!exists(path.join(place.keep, 'claude'))) continue;
        // ...and it is not (through a link) inside the folder about to be removed
        let keepReal, targetReal;
        try { keepReal = real(path.join(place.keep, 'claude')); targetReal = real(target); } catch { continue; }
        if (inside(keepReal, targetReal) || !inside(targetReal, nmReal)) continue;
        const bytes = sizeOf(target);
        rm(target);
        result.removed.push(path.relative(nm, target).split(path.sep).join('/'));
        result.freedBytes += bytes;
        freedLibc = /-musl$/.test(target) ? 'musl' : 'glibc';
      }
    }
    if (result.removed.length) say(`[trim] removed the unused Claude client copy for ${freedLibc} (${Math.round(result.freedBytes / (1024 * 1024))} MB)`);
    return result;
  } catch (e) {
    result.skipped = String((e && e.message) || e).slice(0, 200);
    say(`[trim] could not remove the unused Claude client copy: ${result.skipped}`);
    return result;
  }
}

module.exports = { hostLibc, planTrim, trimPlatformDeps, places };

if (require.main === module) {
  try { trimPlatformDeps(process.argv[2], { log: (m) => console.log(m) }); } catch { /* never fails the caller */ }
  process.exitCode = 0;
}
