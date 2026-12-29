'use strict';
// Tests for lib/gpu-chips.js: fatbin containers are built here with a small helper,
// no NVIDIA files are needed from the repository.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseFatbins, chipsOfSync, chipsOf, runsOn } = require('../lib/gpu-chips.js');

// ---- container builder --------------------------------------------------------

// Builds one fatbin container buffer: header 50 ED 55 BA, u16 version 1, u16 header size
// 16, u64 size, then the entries one after another.
function container(entries) {
  const parts = entries.map((e) => {
    const b = Buffer.alloc(64);
    b.writeUInt16LE(e.kind, 0); // 1 = ptx, 2 = elf
    b.writeUInt32LE(64, 4); // entry header size
    b.writeBigUInt64LE(BigInt(e.data ? e.data.length : 0), 8); // entry size
    b.writeUInt32LE(e.arch >>> 0, 28);
    b.writeBigUInt64LE(e.exact ? 0x100000n : 0n, 40); // bit 0x100000 = exact
    return b;
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(0x50, 0); // magic 50 ED 55 BA
  head[1] = 0xed;
  head[2] = 0x55;
  head[3] = 0xba;
  head.writeUInt16LE(1, 4); // version
  head.writeUInt16LE(16, 6); // header size
  head.writeBigUInt64LE(BigInt(body.length), 8); // size
  return Buffer.concat([head, body]);
}

const elf = (arch, exact) => ({ kind: 2, arch, exact });
const ptx = (arch, exact) => ({ kind: 1, arch, exact });

// ---- parseFatbins -------------------------------------------------------------

test('parseFatbins: elf 86', () => {
  assert.deepStrictEqual(parseFatbins(container([elf(86)])), [{ kind: 'elf', arch: 86, exact: false }]);
});

test('parseFatbins: elf 120 exact', () => {
  assert.deepStrictEqual(parseFatbins(container([elf(120, true)])), [{ kind: 'elf', arch: 120, exact: true }]);
});

test('parseFatbins: ptx 86', () => {
  assert.deepStrictEqual(parseFatbins(container([ptx(86)])), [{ kind: 'ptx', arch: 86, exact: false }]);
});

test('parseFatbins: mixed', () => {
  assert.deepStrictEqual(parseFatbins(container([elf(86), ptx(120, true), elf(86, true)])), [
    { kind: 'elf', arch: 86, exact: false },
    { kind: 'ptx', arch: 120, exact: true },
    { kind: 'elf', arch: 86, exact: true },
  ]);
});

test('parseFatbins: two containers with other bytes between', () => {
  const b = Buffer.concat([
    container([elf(86)]),
    Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    container([ptx(120, true)]),
  ]);
  assert.deepStrictEqual(parseFatbins(b), [
    { kind: 'elf', arch: 86, exact: false },
    { kind: 'ptx', arch: 120, exact: true },
  ]);
});

test('parseFatbins: repeated entries are not repeated', () => {
  const b = Buffer.concat([container([elf(86)]), container([elf(86)])]);
  assert.deepStrictEqual(parseFatbins(b), [{ kind: 'elf', arch: 86, exact: false }]);
});

test('parseFatbins: truncated container', () => {
  const full = container([elf(86), ptx(120)]);
  const cut = full.subarray(0, full.length - 20);
  assert.deepStrictEqual(parseFatbins(cut), [{ kind: 'elf', arch: 86, exact: false }]); // entry beyond the end is skipped
  const cutHeader = full.subarray(0, 30); // only part of the first entry is there
  assert.deepStrictEqual(parseFatbins(cutHeader), []); // still no throw, no loop
});

test('parseFatbins: fake magic inside text', () => {
  const text = Buffer.from('hello 50ED55BA world, but the bytes are here', 'utf8').toString('hex');
  const raw = Buffer.from('prefix ' + Buffer.from([0x50, 0xed, 0x55, 0xba, 0x00, 0x02]).toString('latin1') + ' tail', 'latin1');
  assert.deepStrictEqual(parseFatbins(raw), []); // version and sizes do not match: skipped, no loop
  assert.deepStrictEqual(parseFatbins(Buffer.from(text, 'hex')), []); // just text
});

test('parseFatbins: random 1 MB finishes fast', () => {
  const rand = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < rand.length; i += 4) rand.writeUInt32LE((Math.random() * 0xffffffff) >>> 0, i);
  // sprinkle real magic bytes so the scan has work to do
  for (let i = 0; i < 2000; i++) {
    const at = Math.floor(Math.random() * (rand.length - 16));
    rand[at] = 0x50;
    rand[at + 1] = 0xed;
    rand[at + 2] = 0x55;
    rand[at + 3] = 0xba;
  }
  const t0 = Date.now();
  const out = parseFatbins(rand);
  const ms = Date.now() - t0;
  assert.ok(Array.isArray(out));
  assert.ok(ms < 3000, 'took ' + ms + ' ms');
});

// ---- runsOn --------------------------------------------------------------------

test('runsOn table', () => {
  const elf86 = [{ kind: 'elf', arch: 86, exact: false }];
  const elf80 = [{ kind: 'elf', arch: 80, exact: false }];
  const elf120a = [{ kind: 'elf', arch: 120, exact: true }];
  const ptx86 = [{ kind: 'ptx', arch: 86, exact: false }];
  const ptx120a = [{ kind: 'ptx', arch: 120, exact: true }];

  assert.strictEqual(runsOn(elf86, 86), true); // same number
  assert.strictEqual(runsOn(elf86, 89), true); // same major, higher minor
  assert.strictEqual(runsOn(elf86, 80), false); // same major, lower minor
  assert.strictEqual(runsOn(elf86, 90), false); // other major
  assert.strictEqual(runsOn(elf86, 120), false); // other major
  assert.strictEqual(runsOn(elf80, 86), true); // older, higher minor in the same major
  assert.strictEqual(runsOn(elf120a, 120), true); // exact: only that number
  assert.strictEqual(runsOn(elf120a, 121), false);
  assert.strictEqual(runsOn(elf120a, 86), false);
  assert.strictEqual(runsOn(ptx86, 120), true); // ptx: driver compiles it for higher numbers
  assert.strictEqual(runsOn(ptx86, 80), false);
  assert.strictEqual(runsOn(ptx120a, 121), false); // exact: only that number
  assert.strictEqual(runsOn(ptx120a, 120), true);

  assert.strictEqual(runsOn([], 86), null); // empty chips -> unknown
  assert.strictEqual(runsOn(null, 86), null); // no chips -> unknown
  assert.strictEqual(runsOn(elf86, null), null); // chip unknown
  assert.strictEqual(runsOn(elf86, 0), null); // chip not a positive number
  assert.strictEqual(runsOn(elf86, -1), null);
});

// ---- file lookup ---------------------------------------------------------------

test('chipsOf / chipsOfSync on real files in a temp folder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-chips-'));
  const appDir = path.join(root, 'app');
  const libDir = path.join(root, 'lib');
  const realDir = path.join(root, 'real');
  fs.mkdirSync(appDir);
  fs.mkdirSync(libDir);
  fs.mkdirSync(realDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // program without any code
  const prog = path.join(appDir, 'prog');
  fs.writeFileSync(prog, Buffer.from('#!/bin/sh\necho hi\n'));

  // libggml-cuda.so.1.2.3 with a symlink next to it
  const cudaReal = path.join(realDir, 'libggml-cuda-real.so');
  fs.writeFileSync(cudaReal, container([elf(86), ptx(86)]));
  const cuda = path.join(appDir, 'libggml-cuda.so.1.2.3');
  fs.copyFileSync(cudaReal, cuda);
  fs.symlinkSync(cuda, path.join(appDir, 'libggml-cuda.so')); // symlink resolves to the same real file

  // ../lib/libninfer_ops.so
  fs.writeFileSync(path.join(libDir, 'libninfer_ops.so'), container([elf(120, true)]));

  // nothing found
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-chips-empty-'));
  const emptyApp = path.join(emptyRoot, 'app');
  fs.mkdirSync(emptyApp);
  t.after(() => fs.rmSync(emptyRoot, { recursive: true, force: true }));
  const emptyProg = path.join(emptyApp, 'prog');
  fs.writeFileSync(emptyProg, 'plain\n');

  const want = [
    { kind: 'elf', arch: 86, exact: false },
    { kind: 'ptx', arch: 86, exact: false },
    { kind: 'elf', arch: 120, exact: true },
  ];

  const a = await chipsOf(prog);
  assert.deepStrictEqual(a, want);
  const s = chipsOfSync(prog);
  assert.deepStrictEqual(s, want); // sync and async agree
  const a2 = await chipsOf(prog);
  assert.deepStrictEqual(a2, want); // cache hit, still no repeats

  // starting from the symlink: same union, the cuda file is read once
  const again = await chipsOf(path.join(appDir, 'libggml-cuda.so'));
  assert.deepStrictEqual(again, want);

  // a changed file (other size) is read again
  fs.writeFileSync(cuda, container([elf(89, true)]));
  const changed = await chipsOf(prog);
  assert.deepStrictEqual(changed, [
    { kind: 'elf', arch: 89, exact: true },
    { kind: 'elf', arch: 120, exact: true },
  ]);
  const changedSync = chipsOfSync(prog);
  assert.deepStrictEqual(changedSync, changed); // sync sees the change too

  // nothing found gives null
  assert.strictEqual(await chipsOf(emptyProg), null);
  assert.strictEqual(chipsOfSync(emptyProg), null);
  // missing file gives null
  assert.strictEqual(await chipsOf(path.join(appDir, 'no-such-file')), null);
  assert.strictEqual(chipsOfSync(path.join(appDir, 'no-such-file')), null);
});
// ---- LD_LIBRARY_PATH folders (libDirs) ----------------------------------------

test('libDirs: a matching library with code there counts alone (sync and async); nothing there = the usual candidates; relative folders are ignored', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'chips-libdirs-'));
  const bin = path.join(root, 'bin'); const own = path.join(root, 'lib'); const other = path.join(root, 'other'); const empty = path.join(root, 'empty'); const noCode = path.join(root, 'nocode');
  for (const d of [bin, own, other, empty, noCode]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'prog'), container([elf(86)]));                // the program's own code
  fs.writeFileSync(path.join(root, 'lib', 'libggml-cuda.so'), container([elf(75)]));   // ../lib of the program
  fs.writeFileSync(path.join(other, 'libggml-cuda.so.1'), container([elf(120, true)]));
  fs.writeFileSync(path.join(other, 'libm.so'), container([elf(61)]));         // not an engine library: never read
  fs.writeFileSync(path.join(noCode, 'libggml-cuda.so'), Buffer.from('no code in here'));
  const prog = path.join(bin, 'prog');
  const key = (l) => l.map(c => `${c.kind}:${c.arch}:${c.exact}`).sort();
  const usual = ['elf:75:false', 'elf:86:false'];
  assert.deepStrictEqual(key(chipsOfSync(prog)), usual);
  assert.deepStrictEqual(key(await chipsOf(prog)), usual);
  for (const f of [(o) => chipsOfSync(prog, o), (o) => chipsOf(prog, o)]) {
    assert.deepStrictEqual(key(await f({ libDirs: [other] })), ['elf:120:true'], 'that code alone: not the program, not ../lib');
    assert.deepStrictEqual(key(await f({ libDirs: [empty, other] })), ['elf:120:true']);
    assert.deepStrictEqual(key(await f({ libDirs: [empty] })), usual, 'nothing found there: as today');
    assert.deepStrictEqual(key(await f({ libDirs: [noCode] })), usual, 'a library without code: as today');
    assert.deepStrictEqual(key(await f({ libDirs: ['relative/dir', '', 5] })), usual, 'not absolute: ignored');
    assert.deepStrictEqual(key(await f({ libDirs: [] })), usual);
    assert.deepStrictEqual(key(await f({})), usual);
    assert.deepStrictEqual(key(await f(undefined)), usual);
    assert.deepStrictEqual(key(await f({ libDirs: [path.join(root, 'nowhere'), other] })), ['elf:120:true']);
  }
  assert.strictEqual(chipsOfSync(path.join(root, 'missing'), { libDirs: [other] }), null, 'a missing program stays unknown');
  assert.strictEqual(await chipsOf(path.join(root, 'missing'), { libDirs: [other] }), null);
});
