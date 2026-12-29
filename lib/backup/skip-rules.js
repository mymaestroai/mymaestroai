'use strict';
/**
 * backup/skip-rules.js — which folders a backup leaves out because they can be made again (packages, caches, Python
 * environments) or because their owner marked them (.nobackup, CACHEDIR.TAG). Data safety first: when in doubt a folder
 * IS backed up, and the hub's records, agents' records/memory, and the medical/legal/users/recordings folders are never
 * skipped, whatever markers or names they hold.
 *
 *   area(arch)                     'open' | 'top' | 'protected' for the archive path of a folder
 *   decide({ abs, arch, names })   null | { skip: true, code, why } | { ignored: [{ marker, why }] }
 *   measure(folders, opts)         sizes of skipped folders { abs, arch, dev, ino } (after the agents' boxes run again)
 *   summarize(skipped)             the manifest's folder/marker entries as one summary
 *   fileLevel(skipped)             the manifest's file-level entries (no kind)
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
// What a Python environment holds at its top, spelled exactly (case-sensitive: `Scripts`/`Lib` on Linux is a project's own folder).
const VENV_POSIX = new Set(['bin', 'include', 'lib', 'lib64', 'share', 'etc', 'man', 'pyvenv.cfg', '.gitignore', 'CACHEDIR.TAG', '.nobackup', '.lock', 'pip-selfcheck.json', '__pycache__']);
const VENV_WIN = new Set(['Scripts', 'Include', 'Lib', 'share', 'etc', 'pyvenv.cfg', '.gitignore', 'CACHEDIR.TAG', '.nobackup', '.lock', 'pip-selfcheck.json', '__pycache__']);
const CONDA_NAMES = new Set(['bin', 'sbin', 'lib', 'lib64', 'libexec', 'include', 'share', 'etc', 'ssl', 'man', 'var', 'conda-meta', 'condabin', 'compiler_compat', 'pkgs', 'envs', 'shell', 'fonts', 'mkspecs', 'plugins', 'phrasebooks', 'qml', 'translations', 'nvvm', '.condarc', '.nonadmin', 'LICENSE.txt', 'qt.conf', '_conda', 'CACHEDIR.TAG', '.nobackup', '.gitignore', '__pycache__']);
const CONDA_TRIPLE = /^(x86_64|aarch64|powerpc64le|arm64)-[\w.-]*(linux-gnu|darwin[\d.]*)$/;
const ENV_PARENTS = new Set(['.venvs', 'venvs', 'envs', '.virtualenvs', 'virtualenvs']);
// Exact on purpose: 'env' as a part of a word (environment-model) says nothing, and a wrong guess loses work. A name of
// its own (venv-tools, simvenv) may be a project that made its environment in place, so it is backed up unless its
// agent marks it with .nobackup.
const ENV_NAMES = new Set(['env', '.env', 'venv', '.venv', 'virtualenv', '.virtualenv', 'conda', '.conda', 'conda-env', 'condaenv', 'miniconda', 'miniconda3', 'anaconda', 'anaconda3', 'miniforge', 'miniforge3', 'mambaforge', 'micromamba']);
const VENV_WHY = 'a Python environment that can be made again';

function area(arch) {
  if (typeof arch !== 'string') return 'protected';
  const p = arch.split('/');
  if (p[0] === 'workspaces') {
    if (p.length < 3 || p.some(x => x === '')) return 'protected';
    const x = p[2].toLowerCase();
    return x === 'records' || x === 'memory' ? 'protected' : 'open';
  }
  if (p[0] === 'home' && p[1] === 'share') {
    if (p.some(x => x === '')) return 'protected';
    if (p.length === 3) return 'top';
    if (p.length >= 4) return 'open';
  }
  return 'protected';
}

const lstat = (f) => fs.lstatSync(f);
function isRegular(f) { try { return lstat(f).isFile(); } catch { return false; } }
function isLink(f) { try { return lstat(f).isSymbolicLink(); } catch { return false; } }
function validTag(f) {
  let fd;
  try {
    if (!lstat(f).isFile()) return false;
    fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!fs.fstatSync(fd).isFile()) return false;
    const b = Buffer.alloc(TAG_SIGNATURE.length);
    return fs.readSync(fd, b, 0, b.length, 0) === b.length && b.toString('latin1') === TAG_SIGNATURE;
  } catch { return false; } finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
}
function isDir(f) { try { return lstat(f).isDirectory(); } catch { return false; } }
// An environment: the folder's whole name is one a tool makes an environment in (ENV_NAMES, lower-cased) or it sits in
// a folder made for them (ENV_PARENTS). A name of its own (venv-tools, simvenv) may be a project that made its
// environment in place, so it is backed up unless its agent marks it with .nobackup.
function envName(abs) {
  const base = path.basename(abs).toLowerCase(), parent = path.basename(path.dirname(abs));
  return ENV_NAMES.has(base) || ENV_PARENTS.has(parent);
}
function isVenv(abs, names) {
  if (!Array.isArray(names) || !names.includes('pyvenv.cfg')) return false;   // no lstat for the usual folder
  if (!isRegular(path.join(abs, 'pyvenv.cfg'))) return false;
  const win = process.platform === 'win32';
  const allowed = win ? VENV_WIN : VENV_POSIX;
  // case-sensitive: anything not on the list is somebody's own work next to a `python -m venv .`
  if (!names.every(n => allowed.has(String(n)))) return false;
  try {
    if (win) {
      return isDir(path.join(abs, 'Scripts')) && isRegular(path.join(abs, 'Scripts', 'activate')) &&
        isDir(path.join(abs, 'Lib')) && isDir(path.join(abs, 'Lib', 'site-packages')) && isDir(path.join(abs, 'Include'));
    }
    if (!isDir(path.join(abs, 'bin')) || !isRegular(path.join(abs, 'bin', 'activate'))) return false;
    const lib = path.join(abs, 'lib');
    if (!isDir(lib)) return false;
    let py = 0;
    for (const n of fs.readdirSync(lib)) {   // a folder of someone's own code in lib/ means it is not only an environment
      if (/^(python|pypy)[\d.]+t?$/.test(n)) { if (!isDir(path.join(lib, n))) return false; py++; }
      else if (!(/\.(so|a|la|dylib)(\.[\d.]+)*$/.test(n) || n === 'pkgconfig' || n === 'cmake')) return false;
    }
    return py > 0;
  } catch { return false; }
}
function isConda(abs, names) {
  if (!Array.isArray(names) || !names.includes('conda-meta')) return false;
  // any name that conda never makes (a notebook, a document) means the folder holds work: keep it
  if (!names.every(n => CONDA_NAMES.has(String(n)) || CONDA_TRIPLE.test(String(n)))) return false;
  if (!isDir(path.join(abs, 'conda-meta'))) return false;
  return isRegular(path.join(abs, 'conda-meta', 'history'));
}

function decide({ abs, arch, names }) {
  try {
    if (!Array.isArray(names)) return null;
    const ar = area(arch);
    if (ar !== 'protected') {
      const base = path.basename(abs);
      if (base === 'node_modules') return { skip: true, code: 'node_modules', why: 'packages that can be installed again' };
      if (base === '__pycache__' || base === '.cache') return { skip: true, code: 'cache', why: 'a cache' };
      // environments only below an agent's folder (never at home/share/<a> itself), and only when named like one
      if (ar === 'open' && envName(abs)) {
        if (isVenv(abs, names)) return { skip: true, code: 'venv', why: VENV_WHY };
        if (isConda(abs, names)) return { skip: true, code: 'conda', why: VENV_WHY };
      }
    }
    const ignored = [];
    let skip = null;
    for (const marker of ['.nobackup', 'CACHEDIR.TAG']) {
      if (!names.includes(marker)) continue;
      const f = path.join(abs, marker);
      if (isLink(f)) { ignored.push({ marker, why: 'marker ignored: it is a link' }); continue; }
      const valid = marker === '.nobackup' ? isRegular(f) : validTag(f);
      if (!valid) continue;
      if (ar === 'open') {
        if (!skip) skip = marker === '.nobackup' ? { skip: true, code: 'nobackup', why: 'marked .nobackup' } : { skip: true, code: 'cachedir', why: 'marked as a cache (CACHEDIR.TAG)' };
      } else ignored.push({ marker, why: 'marker ignored: this folder is always backed up' });
    }
    if (skip) return skip;
    return ignored.length ? { ignored } : null;
  } catch { return null; }
}

// Sizes of folders left out, so the backup can say how much it saved. Never follows links. Shares one time/entry budget.
// The folders are the saved paths, looked at again after the agents ran: a folder that is gone, no longer the one saved (a
// link, another folder: dev/ino differ), a subfolder or file that is gone by the time it is looked at, or a part that
// cannot be read is not counted, and the total says "at least".
async function measure(folders, { maxMs = 60000, maxEntries = 3000000 } = {}) {
  const deadline = Date.now() + maxMs;
  let entries = 0, out = false;
  const results = [];
  for (const fol of Array.isArray(folders) ? folders : []) {
    const r = { bytes: 0, files: 0, atLeast: false };
    results.push(r);
    if (out) { r.atLeast = true; continue; }
    const root = fol && fol.abs;
    let rst;
    // any error on the first look, ENOENT (the folder is gone) included, means it cannot be counted: "at least"
    try { rst = await fsp.lstat(root); } catch { r.atLeast = true; continue; }
    if (!rst.isDirectory() || (fol.dev != null && rst.dev !== fol.dev) || (fol.ino != null && rst.ino !== fol.ino)) { r.atLeast = true; continue; }
    const stack = [{ dir: root, checked: true }];
    while (stack.length) {
      if (Date.now() > deadline || entries > maxEntries) { out = true; r.atLeast = true; break; }
      const { dir, checked } = stack.pop();
      if (!checked) {   // a subfolder may have been swapped for a link or gone since it was listed: "at least" either way
        try { if (!(await fsp.lstat(dir)).isDirectory()) { r.atLeast = true; continue; } } catch { r.atLeast = true; continue; }
      }
      let list;
      try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { r.atLeast = true; continue; }
      // each entry is looked at again: a subfolder may have been swapped for a link or gone, a file gone (ENOENT) or
      // unreadable since it was listed. Either way the size says "at least" (it may have held work); links are never followed or counted.
      // 64 at a time: one folder may hold hundreds of thousands of files, and the time limit must be able to stop it
      for (let i = 0; i < list.length && !out; i += 64) {
        const part = list.slice(i, i + 64);
        const sts = await Promise.all(part.map(e => fsp.lstat(path.join(dir, e.name)).catch(() => null)));
        entries += part.length;
        sts.forEach((st, k) => {
          if (st === null) r.atLeast = true;
          else if (st.isDirectory()) stack.push({ dir: path.join(dir, part[k].name), checked: false });
          else if (st.isFile()) { r.bytes += st.size; r.files++; }
        });
        if (Date.now() > deadline || entries > maxEntries) { out = true; r.atLeast = true; }
      }
      if (out) break;
      await new Promise(res => setImmediate(res));
    }
  }
  return results;
}

const isEntry = (e) => !!e && typeof e === 'object' && !Array.isArray(e);
function fileLevel(skipped) {
  return (Array.isArray(skipped) ? skipped : []).filter(e => !(isEntry(e) && e.kind));
}
function summarize(skipped) {
  const list = Array.isArray(skipped) ? skipped : [];
  const folders = list.filter(e => isEntry(e) && e.kind === 'folder' && typeof e.path === 'string');
  const markersIgnored = list.filter(e => isEntry(e) && e.kind === 'marker' && typeof e.path === 'string').length;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const items = folders.map(e => ({ path: e.path, why: typeof e.why === 'string' ? e.why : '', bytes: num(e.bytes), ...(e.atLeast === true ? { atLeast: true } : {}) }));
  items.sort((a, b) => b.bytes - a.bytes);
  return { folders: folders.length, bytes: items.reduce((s, e) => s + e.bytes, 0), atLeast: items.some(e => e.atLeast), markersIgnored, top: items.slice(0, 100) };
}

module.exports = { TAG_SIGNATURE, area, decide, measure, summarize, fileLevel };
