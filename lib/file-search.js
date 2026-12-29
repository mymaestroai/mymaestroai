'use strict';
// The file searches behind the Glob and Grep tools, as pure synchronous functions with no child handling.
// They run inside a short-lived child process (lib/file-search-child.js, started by lib/file-search-run.js),
// because a big tree keeps them busy for seconds and the server must not stand still meanwhile.

const fs = require('fs');
const path = require('path');
const pathConfine = require('./path-confine');

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '.cache']);
const MAX_GREP_FILE = 16 * 1024 * 1024;
const FULL_CAP = 32 * 1024 * 1024;
const CUT_LINE = '(list cut at 32 MB)';

function globToRegExp(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const j = g.indexOf('}', i); if (j > i) { re += '(' + g.slice(i + 1, j).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')'; i = j; } else re += '\\{'; }
    else if ('.+^$()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp(`(^|/)${re}$`);
}

/** true if `p` stays inside the real mount roots once every symlink on the path is resolved (always true without mounts). */
function confined(p, realMounts) {
  if (!realMounts) return true;
  let land; try { land = pathConfine.resolveLanding(p); } catch { return false; }
  return pathConfine.underAny(land, realMounts);
}

/** The whole list as one text, cut at `cap` bytes at a line end with a last line that says so. */
function joinCapped(paths, cap = FULL_CAP) {
  const out = [];
  let bytes = 0;
  for (const p of paths) {
    const n = Buffer.byteLength(p) + 1;
    if (bytes + n > cap) { out.push(CUT_LINE); return out.join('\n'); }
    bytes += n;
    out.push(p);
  }
  return out.join('\n');
}

/** { total, shown: the first `limit` paths, full: all paths joined by a newline, or null unless asked }. Throws what globSync throws. */
function globSearch({ pattern, base, realMounts = null, limit = 200, full = false, cap = FULL_CAP }) {
  const files = fs.globSync(pattern, { cwd: base, exclude: (name) => SKIP_DIRS.has(path.basename(String(name))) });
  const rows = [];
  for (const f of files) {
    const abs = path.resolve(base, f);
    if (realMounts && !confined(abs, realMounts)) continue;   // never list a match that resolves outside the box
    try { const st = fs.statSync(abs); if (st.isFile()) rows.push({ full: abs, m: st.mtimeMs }); } catch {}
  }
  rows.sort((a, b) => b.m - a.m);
  return {
    total: rows.length,
    shown: rows.slice(0, limit).map(r => r.full),
    full: full ? joinCapped(rows.map(r => r.full), cap) : null,
  };
}

/**
 * true when the OPENED file lies inside the mounts, whatever its name points to by now. Linux says where a descriptor leads. Elsewhere the
 * name is resolved again and must lead, inside the mounts, to the very file that is open (same device and inode).
 */
function openedInside(fd, f, realMounts, platform = process.platform) {
  if (platform === 'linux') return pathConfine.underAny(fs.readlinkSync(`/proc/self/fd/${fd}`), realMounts);
  const land = pathConfine.resolveLanding(f);
  if (!pathConfine.underAny(land, realMounts)) return false;
  const a = fs.fstatSync(fd, { bigint: true }), b = fs.lstatSync(land, { bigint: true });
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * The file's bytes, or its size when it is over MAX_GREP_FILE. The walk checked the name; between then and now the file or a folder
 * above it can have become a link out of the box, so what was really opened is checked before anything is read. Throws when outside.
 */
function readInside(f, realMounts) {
  const fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));   // non-blocking: a pipe put in its place must not hang
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a file');
    if (realMounts) {
      if (!openedInside(fd, f, realMounts)) throw new Error('outside the box');
    }
    return st.size > MAX_GREP_FILE ? st.size : fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

/** Pure-Node grep for machines without ripgrep: walks text files under target, honours globs and modes. Returns the lines; throws Error('bad regex: ...'). */
function nodeGrep({ pattern, target, mode, ctxA, ctxB, showN, ci, multi, globs = [], realMounts = null }) {
  let re;
  try { re = new RegExp(pattern, (ci ? 'i' : '') + (multi ? 's' : '') + 'g'); } catch (e) { throw new Error(`bad regex: ${e.message}`); }
  const matchers = globs.map(globToRegExp);
  const files = [];
  const skipped = [];
  let tooDeep = 0, capped = false;
  const walk = (p, depth) => {
    if (realMounts && !confined(p, realMounts)) return;   // never follow a symlink out of the box (ripgrep does not follow; this fallback must not either)
    let st; try { st = fs.statSync(p); } catch { return; }
    if (st.isFile()) {
      if (!matchers.length || matchers.some(m => m.test(p))) {
        if (st.size > MAX_GREP_FILE) skipped.push([p, st.size]); else files.push(p);
      }
      return;
    }
    if (!st.isDirectory()) return;
    if (depth > 25) { tooDeep++; return; }
    let names; try { names = fs.readdirSync(p); } catch { return; }
    for (const n of names) { if (SKIP_DIRS.has(n)) continue; walk(path.join(p, n), depth + 1); }
  };
  walk(target, 0);
  const out = [];
  for (const f of files) {
    let buf; try { buf = readInside(f, realMounts); } catch { continue; }
    if (typeof buf === 'number') { skipped.push([f, buf]); continue; }
    if (buf.subarray(0, 1024).includes(0)) continue;
    const text = buf.toString('utf8');
    if (multi) {
      re.lastIndex = 0; const m = re.exec(text); if (!m) continue;
      if (mode === 'files_with_matches') { out.push(f); continue; }
      if (mode === 'count') { let c = 0; for (let h = m; h; h = re.exec(text)) { c++; if (!h[0]) re.lastIndex++; } out.push(`${f}:${c}`); continue; }
      re.lastIndex = 0; let mm; while ((mm = re.exec(text))) { if (out.length >= 5000) { capped = true; break; } const ln = text.slice(0, mm.index).split('\n').length; out.push(`${f}${showN ? `:${ln}` : ''}:${mm[0].split('\n')[0]}`); if (!mm[0]) re.lastIndex++; }
      continue;
    }
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const hits = [];
    for (let i = 0; i < lines.length; i++) { re.lastIndex = 0; if (re.test(lines[i])) hits.push(i); }
    if (!hits.length) continue;
    if (mode === 'files_with_matches') { out.push(f); continue; }
    if (mode === 'count') { out.push(`${f}:${hits.length}`); continue; }
    const hitSet = new Set(hits);
    let lastShown = -1;
    for (const i of hits) {
      const from = Math.max(0, i - ctxB), to = Math.min(lines.length - 1, i + ctxA);
      if (lastShown >= 0 && from > lastShown + 1) out.push('--');
      for (let j = Math.max(from, lastShown + 1); j <= to; j++) { const sep = hitSet.has(j) ? ':' : '-'; out.push(`${f}${showN ? `${sep}${j + 1}` : ''}${sep}${lines[j]}`); }
      lastShown = Math.max(lastShown, to);
    }
  }
  // Whatever was not searched is said first (so paging can never hide it): files over the size limit, folders too deep, a stopped multiline search
  const notes = skipped.map(([f, s]) => `skipped ${f}: ${(s / (1024 * 1024)).toFixed(1)} MiB (over 16 MiB limit, not searched)`);
  if (tooDeep) notes.push(`skipped ${tooDeep} folder${tooDeep === 1 ? '' : 's'} more than 25 levels deep (not searched)`);
  if (capped) notes.push('stopped at 5000 matching lines (more matches not shown; narrow the pattern or the path)');
  return notes.length ? notes.concat(out) : out;
}

module.exports = { SKIP_DIRS, FULL_CAP, CUT_LINE, globToRegExp, confined, globSearch, nodeGrep, openedInside };
