'use strict';
// Reads the NVIDIA code inside a program and its engine libraries (fatbin containers,
// magic 50 ED 55 BA) and reports the chips it was built for.
// A chip counts as unsupported only when the code was read and nothing in it runs there;
// anything unreadable is null (unknown), never a refusal.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MAGIC = Buffer.from([0x50, 0xed, 0x55, 0xba]);
const EXACT_FLAG = 0x100000n; // bit 0x100000 of the entry flags = exact (sm_XXXa)
const SYNC_MAX_BYTES = 256 * 1024 * 1024; // sync: files over this that are not cached yet -> null
const ASYNC_MAX_BYTES = 1024 * 1024 * 1024; // async: files over this are skipped -> null
const LIB_NAME = /\.so(\.|$)/; // base name looks like a shared library
const LIB_WORDS = /(cuda|ninfer_ops)/; // and mentions one of the engine libraries

// One cache for both entry points: real path -> { size, mtimeMs, chips }.
// Valid while size and mtimeMs are equal.
const cache = new Map();

// Every fatbin container: header { u32 magic, u16 version=1, u16 headerSize=16, u64 size },
// then entries { u16 kind (1=ptx, 2=elf), u32 headerSize, u64 size, u32 arch at 28, u64 flags at 40 }.
// Never throws, never loops: every step moves forward and sizes are checked against the buffer.
function parseFatbins(buffer) {
  const out = [];
  if (!Buffer.isBuffer(buffer)) return out;
  const seen = new Set();
  const b = buffer;
  let at = 0;
  while ((at = b.indexOf(MAGIC, at)) >= 0) {
    if (at + 16 > b.length) break; // no room for a container header
    const version = b.readUInt16LE(at + 4);
    const head = b.readUInt16LE(at + 6);
    const size = Number(b.readBigUInt64LE(at + 8));
    if (version !== 1 || head !== 16 || !Number.isSafeInteger(size) || size <= 0) {
      at += 4; // not a container (or damaged header): move forward
      continue;
    }
    // Entries that fit completely inside the buffer are still read when the
    // declared size reaches past the end (truncated file).
    const end = Math.min(at + 16 + size, b.length);
    let p = at + 16;
    while (p + 64 <= end) {
      const kind = b.readUInt16LE(p);
      const hs = b.readUInt32LE(p + 4);
      const sz = Number(b.readBigUInt64LE(p + 8));
      const arch = b.readUInt32LE(p + 28);
      const flags = b.readBigUInt64LE(p + 40);
      if (hs < 32 || hs > 4096 || !Number.isSafeInteger(sz) || p + hs + sz > end) break; // damaged entry
      if (kind === 1 || kind === 2) {
        const exact = (flags & EXACT_FLAG) !== 0n;
        const key = kind + ':' + arch + ':' + exact;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ kind: kind === 1 ? 'ptx' : 'elf', arch, exact });
        }
      }
      p += hs + sz; // hs >= 32, so p always moves forward
    }
    at = end; // size > 0, so this always moves forward
  }
  return out;
}

function addUnique(list, seen, chips) {
  if (!Array.isArray(chips)) return;
  for (const c of chips) {
    if (!c || typeof c !== 'object') continue;
    if (c.kind !== 'elf' && c.kind !== 'ptx') continue;
    if (!Number.isInteger(c.arch) || c.arch <= 0) continue;
    if (typeof c.exact !== 'boolean') continue;
    const key = c.kind + ':' + c.arch + ':' + c.exact;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ kind: c.kind, arch: c.arch, exact: c.exact });
  }
}

function isLibName(name) {
  return LIB_NAME.test(name) && LIB_WORDS.test(name);
}

// The program itself first, then files in its folder and in ../lib whose base name
// matches the library pattern; symlinks resolved, each real file once.
function candidatesSync(prog) {
  const out = [prog];
  const seen = new Set(out);
  const dirs = [path.dirname(prog), path.join(path.dirname(prog), '..', 'lib')];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // no such folder: not an error for the lookup
    }
    for (const name of names) {
      if (!isLibName(name)) continue;
      const full = path.join(dir, name);
      let real;
      try {
        real = fs.realpathSync(full);
      } catch {
        continue; // dangling symlink or gone: skip it
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

// LD_LIBRARY_PATH folders: the loader takes the engine libraries from there first, so when a matching library is found in
// one of them (absolute folders only), these are the files that count; nothing found there = the usual candidates.
function libDirsOf(opts) {
  const dirs = opts && Array.isArray(opts.libDirs) ? opts.libDirs : [];
  return dirs.filter((d) => typeof d === 'string' && path.isAbsolute(d));
}

function libFilesSync(dirs) {
  const out = [];
  const seen = new Set();
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.slice().sort()) {
      if (!isLibName(name)) continue;
      let real;
      try {
        real = fs.realpathSync(path.join(dir, name));
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

async function libFilesOf(dirs) {
  const out = [];
  const seen = new Set();
  for (const dir of dirs) {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names.slice().sort()) {
      if (!isLibName(name)) continue;
      let real;
      try {
        real = await fsp.realpath(path.join(dir, name));
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function chipsOfSync(binary, opts) {
  try {
    if (typeof binary !== 'string' || binary === '') return null;
    const prog = fs.realpathSync(binary); // missing file -> null
    const dirs = libDirsOf(opts);
    if (dirs.length) {
      const own = [];
      const ownSeen = new Set();
      for (const real of libFilesSync(dirs)) {
        const st = fs.statSync(real);
        const hit = cache.get(real);
        let chips;
        if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) chips = hit.chips;
        else {
          if (st.size > SYNC_MAX_BYTES) return null;
          chips = parseFatbins(fs.readFileSync(real));
          cache.set(real, { size: st.size, mtimeMs: st.mtimeMs, chips });
        }
        addUnique(own, ownSeen, chips);
      }
      if (own.length > 0) return own; // the code of the libraries the loader takes first, alone
    }
    const files = candidatesSync(prog);
    const list = [];
    const seen = new Set();
    for (const real of files) {
      const st = fs.statSync(real);
      const hit = cache.get(real);
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
        addUnique(list, seen, hit.chips);
        continue;
      }
      if (st.size > SYNC_MAX_BYTES) return null; // too big, not cached yet -> unknown
      const chips = parseFatbins(fs.readFileSync(real));
      cache.set(real, { size: st.size, mtimeMs: st.mtimeMs, chips });
      addUnique(list, seen, chips);
    }
    return list.length > 0 ? list : null; // no code found -> unknown
  } catch {
    return null; // any error -> unknown
  }
}

async function candidatesOf(binary) {
  const prog = await fsp.realpath(binary);
  const out = [prog];
  const seen = new Set(out);
  const dirs = [path.dirname(prog), path.join(path.dirname(prog), '..', 'lib')];
  for (const dir of dirs) {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isLibName(name)) continue;
      const full = path.join(dir, name);
      let real;
      try {
        real = await fsp.realpath(full);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

async function chipsOf(binary, opts) {
  try {
    if (typeof binary !== 'string' || binary === '') return null;
    const dirs = libDirsOf(opts);
    if (dirs.length) {
      await fsp.realpath(binary); // a missing program is unknown, whatever the folders hold
      const own = [];
      const ownSeen = new Set();
      for (const real of await libFilesOf(dirs)) {
        const st = await fsp.stat(real);
        const hit = cache.get(real);
        let chips;
        if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) chips = hit.chips;
        else {
          if (st.size > ASYNC_MAX_BYTES) return null;
          chips = parseFatbins(await fsp.readFile(real));
          cache.set(real, { size: st.size, mtimeMs: st.mtimeMs, chips });
        }
        addUnique(own, ownSeen, chips);
      }
      if (own.length > 0) return own;
    }
    const files = await candidatesOf(binary);
    const list = [];
    const seen = new Set();
    for (const real of files) {
      const st = await fsp.stat(real);
      const hit = cache.get(real);
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
        addUnique(list, seen, hit.chips);
        continue;
      }
      if (st.size > ASYNC_MAX_BYTES) return null; // files over 1 GB are skipped -> unknown
      const chips = parseFatbins(await fsp.readFile(real));
      cache.set(real, { size: st.size, mtimeMs: st.mtimeMs, chips });
      addUnique(list, seen, chips);
    }
    return list.length > 0 ? list : null;
  } catch {
    return null; // missing file or any error -> unknown
  }
}

// true | false | null. Null when the chips or the chip are unknown.
// elf not exact: same major, minor equal or higher. ptx not exact: number equal or higher.
// exact: only that very number.
function runsOn(chips, chip) {
  if (!Array.isArray(chips) || chips.length === 0) return null;
  if (typeof chip !== 'number' || !Number.isFinite(chip) || chip <= 0) return null;
  let known = false;
  for (const c of chips) {
    if (!c || typeof c !== 'object') continue;
    if (c.kind !== 'elf' && c.kind !== 'ptx') continue;
    if (!Number.isInteger(c.arch) || c.arch <= 0) continue;
    known = true;
    if (c.exact === true) {
      if (chip === c.arch) return true;
    } else if (c.kind === 'elf') {
      if (Math.floor(chip / 10) === Math.floor(c.arch / 10) && chip >= c.arch) return true;
    } else if (chip >= c.arch) {
      return true; // ptx: the driver compiles it for any higher number
    }
  }
  return known ? false : null;
}

module.exports = { parseFatbins, chipsOfSync, chipsOf, runsOn };