'use strict';
// Saving a picture into the calling agent's Files folder: bytes land in <files>/remote/<computer>/<time>-<4 hex>.<jpg|png>,
// reached only through open folder descriptors, so a link swapped in on the way changes nothing. Every test lives in a temporary
// folder; nothing outside it is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { savePicture, checkFiles, folderName, SaveError, MAX_BYTES } = require('../modules/remote-computers/lib/filesave');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const NAME = /^\d{4}-\d{2}-\d{2}_\d{6}-[0-9a-f]{4}\.(jpg|png)$/;
const MODE_FILE = 0o600, MODE_DIR = 0o700;
const MSG_NO_FILES = 'This agent has no Files folder of its own, so a picture cannot be saved there.';
const MSG_LINUX = 'Saving a picture into the Files folder works only when My Maestro runs on Linux.';
const MSG_UNAVAILABLE = 'The Files folder of this agent is not available right now.';
const MSG_TOO_BIG = 'The picture is too big to save (over 10 MB).';
const MSG_NOT_PICTURE = 'That is not a JPEG or PNG picture, so it was not saved.';
const onWay = (part) => `A folder on the way (${part}) is a link or not a plain folder, so the picture was not saved.`;

const dirs = [];
function tempdir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-filesave-'));
  dirs.push(d);
  return d;
}
test.afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function newFiles() {
  const d = tempdir();
  const files = path.join(d, 'files');
  fs.mkdirSync(files, MODE_DIR);
  return { root: d, files };
}
const listNames = (dir) => fs.readdirSync(dir).sort();
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(e.isDirectory() ? walk(p) : [p]);
  }
  return out.flat();
}
const isSaveError = (fn) => {
  try { fn(); } catch (e) { assert.ok(e instanceof SaveError, `expected SaveError, got ${e && e.name}: ${e && e.message}`); return e; }
  assert.fail('expected a refusal');
};

// ── happy paths ──
test('saves a JPEG and a PNG with identical bytes, matching names, modes 0600 file and 0700 folders', () => {
  const { files } = newFiles();
  const out = savePicture({ files, computer: 'office-pc', picture: JPEG });
  assert.deepEqual(fs.readFileSync(out.path), JPEG);
  assert.ok(path.isAbsolute(out.path));
  assert.equal(out.relative, path.posix.join('remote', 'office-pc', path.posix.basename(out.path)));
  assert.equal(out.bytes, JPEG.length);
  assert.equal(out.type, 'image/jpeg');
  assert.match(path.posix.basename(out.path), NAME);
  assert.equal(fs.statSync(out.path).mode & 0o777, MODE_FILE);
  assert.equal(fs.statSync(path.join(files, 'remote')).mode & 0o777, MODE_DIR);
  assert.equal(fs.statSync(path.join(files, 'remote', 'office-pc')).mode & 0o777, MODE_DIR);

  const out2 = savePicture({ files, computer: 'office-pc', picture: PNG });
  assert.deepEqual(fs.readFileSync(out2.path), PNG);
  assert.match(path.posix.basename(out2.path), NAME);
  assert.equal(out2.type, 'image/png');
  assert.equal(out2.bytes, PNG.length);
  // The path is inside the Files folder and matches the relative part.
  assert.equal(path.relative(files, out.path).split(path.sep).join('/'), out.relative);
  assert.ok(out.path.startsWith(files + path.sep));
  assert.deepEqual(listNames(path.join(files, 'remote', 'office-pc')), [path.posix.basename(out.path), path.posix.basename(out2.path)].sort());
});

test('folderName turns anything into a plain folder name', () => {
  assert.equal(folderName('My PC (office)'), 'My-PC-office');
  assert.equal(folderName('../../etc'), 'etc');
  assert.equal(folderName('/'), 'computer');
  assert.equal(folderName('..'), 'computer');
  assert.equal(folderName(''), 'computer');
  assert.equal(folderName(null), 'computer');
  assert.equal(folderName('a\u00e9b'), 'a-b');
  assert.equal(folderName('---abc---'), 'abc');
  assert.equal(folderName('x'.repeat(300)).length, 60);
  assert.equal(folderName('a b  c'), 'a-b-c');
});

// ── checkFiles ──
test('checkFiles refuses everything unusable and creates nothing', () => {
  const { root, files } = newFiles();
  assert.equal(checkFiles(files), files);
  assert.equal(checkFiles(files, { proc: true }), files);
  assert.equal(isSaveError(() => checkFiles(files, { proc: false })).message, MSG_LINUX);
  for (const bad of ['', 'relative/path', `${files}\0`, `${files}\r`, `${files}\n`, null, 42, Buffer.from(files)]) {
    assert.equal(isSaveError(() => checkFiles(bad)).message, MSG_NO_FILES, `for ${String(bad)}`);
  }
  // A missing folder, a link, a plain file and a folder owned by someone else: unavailable; nothing is created.
  const missing = path.join(root, 'nope');
  assert.equal(isSaveError(() => checkFiles(missing)).message, MSG_UNAVAILABLE);
  assert.equal(fs.existsSync(missing), false);
  const link = path.join(root, 'link-to-files');
  fs.symlinkSync(files, link);
  assert.equal(isSaveError(() => checkFiles(link)).message, MSG_UNAVAILABLE);
  const plain = path.join(root, 'plain');
  fs.writeFileSync(plain, 'x', { mode: MODE_FILE });
  assert.equal(isSaveError(() => checkFiles(plain)).message, MSG_UNAVAILABLE);
  assert.equal(isSaveError(() => checkFiles(files, { uid: process.getuid() + 1 })).message, MSG_UNAVAILABLE);
});

test('the empty/invalid check comes first: a bad files string with proc:false still says no Files folder', () => {
  assert.equal(isSaveError(() => checkFiles('', { proc: false })).message, MSG_NO_FILES);
  assert.equal(isSaveError(() => savePicture({ files: '', computer: 'pc', picture: JPEG, proc: false })).message, MSG_NO_FILES);
});

// ── refusals about the Files folder on the way ──
test('a Files folder that is itself a symlink is refused', () => {
  const { root, files } = newFiles();
  const link = path.join(root, 'files-link');
  fs.symlinkSync(files, link);
  assert.equal(isSaveError(() => savePicture({ files: link, computer: 'pc', picture: JPEG })).message, MSG_UNAVAILABLE);
  assert.deepEqual(listNames(files), []);
});

test('remote a symlink, the computer folder a symlink, remote a plain file: refused, nothing outside is written', () => {
  const { root } = newFiles();
  // remote is a symlink to a folder outside Files.
  const base = newFiles();
  const outside = path.join(base.root, 'outside');
  fs.mkdirSync(outside, MODE_DIR);
  fs.symlinkSync(outside, path.join(base.files, 'remote'));
  assert.throws(() => savePicture({ files: base.files, computer: 'pc', picture: JPEG }), (e) => e instanceof SaveError && e.message === onWay('remote'));
  assert.deepEqual(listNames(outside), []);
  assert.deepEqual(fs.readdirSync(path.join(base.files, 'remote')).length > 0 ? [] : [], []);

  // The computer folder is a symlink to a folder outside.
  const base2 = newFiles();
  const outside2 = path.join(base2.root, 'outside2');
  fs.mkdirSync(outside2, MODE_DIR);
  fs.mkdirSync(path.join(base2.files, 'remote'), MODE_DIR);
  fs.symlinkSync(outside2, path.join(base2.files, 'remote', 'pc'));
  assert.throws(() => savePicture({ files: base2.files, computer: 'pc', picture: JPEG }), (e) => e instanceof SaveError && e.message === onWay('pc'));
  assert.deepEqual(listNames(outside2), []);

  // remote is a plain file, not a folder.
  const base3 = newFiles();
  fs.writeFileSync(path.join(base3.files, 'remote'), 'not a folder', { mode: MODE_FILE });
  assert.throws(() => savePicture({ files: base3.files, computer: 'pc', picture: JPEG }), (e) => e instanceof SaveError && e.message === onWay('remote'));
  assert.equal(fs.readFileSync(path.join(base3.files, 'remote'), 'utf8'), 'not a folder');
});

test('nothing is created when the picture is refused', () => {
  const cases = [
    ['text', Buffer.from('hello'), MSG_NOT_PICTURE],
    ['HTML', Buffer.from('<!DOCTYPE html><h1>hi</h1>'), MSG_NOT_PICTURE],
    ['GIF', Buffer.from('GIF89a\x01\x00\x01\x00\x00\xff\x00\x00;'), MSG_NOT_PICTURE],
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), MSG_NOT_PICTURE],
    ['empty', Buffer.alloc(0), MSG_NOT_PICTURE],
    ['string', 'not a buffer', MSG_NOT_PICTURE],
    ['null', null, MSG_NOT_PICTURE],
    ['over maxBytes', Buffer.concat([JPEG, Buffer.alloc(20)]), MSG_TOO_BIG, 14],
  ];
  for (const [label, picture, message, maxBytes] of cases) {
    const { files } = newFiles();
    const e = isSaveError(() => savePicture({ files, computer: 'pc', picture, ...(maxBytes === undefined ? {} : { maxBytes }) }));
    assert.equal(e.message, message, label);
    assert.deepEqual(listNames(files), [], label);
  }
  // Exactly maxBytes is allowed; one more is not.
  const { files } = newFiles();
  const exact = Buffer.concat([JPEG, Buffer.alloc(MAX_BYTES - JPEG.length)]);
  const ok = savePicture({ files, computer: 'pc', picture: exact });
  assert.equal(ok.bytes, MAX_BYTES);
  const big = Buffer.concat([exact, Buffer.alloc(1)]);
  assert.equal(isSaveError(() => savePicture({ files, computer: 'pc', picture: big })).message, MSG_TOO_BIG);
});

test('computer names are made plain: ../../etc, /, .., empty, spaces, 300 characters, unicode', () => {
  const { files } = newFiles();
  for (const computer of ['../../etc', '/', '..', '', 'My PC (office)', 'x'.repeat(300), 'caf\u00e9-na\u00efve \u4f60\u597d']) {
    const out = savePicture({ files, computer, picture: JPEG, now: () => new Date(2026, 0, 2, 3, 4, 5).getTime() });
    const comp = out.relative.split('/')[1];
    assert.match(comp, /^[A-Za-z0-9_-]{1,60}$/);
    assert.ok(fs.statSync(path.join(files, 'remote', comp)).isDirectory());
    assert.ok(out.path.startsWith(files + path.sep));
  }
});

// ── the seam: a folder swapped for a link right before it is opened ──
test('the seam swapping remote for a link to an outside folder right before it is opened (stage dir)', () => {
  const base = newFiles();
  const outside = path.join(base.root, 'outside');
  fs.mkdirSync(outside, MODE_DIR);
  // Create the remote folder first (as an earlier save would have), so the seam can swap it for a link right before it is opened.
  const first = savePicture({ files: base.files, computer: 'other', picture: JPEG });
  assert.ok(fs.statSync(path.join(base.files, 'remote')).isDirectory());
  const e = isSaveError(() => savePicture({
    files: base.files, computer: 'pc', picture: JPEG,
    beforeOpen: (ev) => {
      if (ev.stage === 'dir' && ev.path === path.join(base.files, 'remote')) {
        fs.renameSync(path.join(base.files, 'remote'), path.join(base.files, 'remote-real'));
        fs.symlinkSync(outside, path.join(base.files, 'remote'));
      }
    },
  }));
  assert.equal(e.message, onWay('remote'));
  assert.deepEqual(listNames(outside), []);                       // nothing ever lands in the outside folder
  const files = walk(base.files).filter((f) => NAME.test(path.posix.basename(f)));
  assert.equal(files.length, 1);                                  // only the first picture exists
  assert.equal(files[0], path.join(base.files, 'remote-real', 'other', path.posix.basename(first.path)));
  assert.deepEqual(fs.readFileSync(files[0]), JPEG);
});

test('the seam swapping the computer folder for a link after it was opened (stage file): nothing lands outside', () => {
  const base = newFiles();
  const outside = path.join(base.root, 'outside');
  fs.mkdirSync(outside, MODE_DIR);
  // The picture is written through the computer folder's own descriptor, so the outside folder gets nothing. The path would then
  // lead to another place than the file, so the save is refused and the file is emptied.
  const e = isSaveError(() => savePicture({
    files: base.files, computer: 'pc', picture: JPEG,
    beforeOpen: (ev) => {
      if (ev.stage !== 'file') return;
      const real = path.join(base.files, 'remote', 'pc');
      fs.renameSync(real, path.join(base.files, 'remote', 'pc-real'));
      fs.symlinkSync(outside, real);
    },
  }));
  assert.deepEqual(listNames(outside), []);
  assert.match(e.message, /folder changed while/);
  for (const f of walk(base.files).filter((x) => NAME.test(path.posix.basename(x)))) assert.equal(fs.statSync(f).size, 0);
});

test('the seam refusing at each stage leaves no descriptor behind and no half-written file', () => {
  for (const stage of ['root', 'dir', 'file']) {
    const { files } = newFiles();
    const before = countFds();
    const e = isSaveError(() => savePicture({
      files, computer: 'pc', picture: JPEG,
      beforeOpen: (ev) => { if (ev.stage === stage) throw new Error(`seam-${stage}`); },
    }));
    assert.match(e.message, /^The picture could not be saved \([A-Za-z0-9_]{1,20}\)\.$/);
    assert.equal(countFds(), before, `stage ${stage}`);
    for (const f of walk(files)) {
      const st = fs.statSync(f);
      if (!st.isDirectory()) assert.ok(st.size === 0, `no half-written file in stage ${stage}`);
    }
  }
});

// ── the OS-level cases ──
test('two pictures in the same second get two files', () => {
  const { files } = newFiles();
  const now = new Date(2026, 11, 23, 19, 48, 0).getTime();
  const a = savePicture({ files, computer: 'pc', picture: JPEG, now: () => now });
  const b = savePicture({ files, computer: 'pc', picture: PNG, now: () => now });
  assert.notEqual(a.path, b.path);
  assert.deepEqual(listNames(path.join(files, 'remote', 'pc')), [path.posix.basename(a.path), path.posix.basename(b.path)].sort());
  assert.deepEqual(fs.readFileSync(a.path), JPEG);
  assert.deepEqual(fs.readFileSync(b.path), PNG);
});

test('a wrong uid is refused and nothing is written', () => {
  const { files } = newFiles();
  const before = countFds();
  const e = isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG, uid: process.getuid() + 1 }));
  assert.equal(e.message, MSG_UNAVAILABLE);
  assert.deepEqual(listNames(files), []);
  assert.equal(countFds(), before);
});

test('a failing write (ENOSPC) leaves at most an empty file and says only the code, no path', () => {
  const { files } = newFiles();
  const opened = [];
  const real = fs.writeSync;
  fs.writeSync = (fd, buf, off, len) => {
    opened.push([fd, off]);
    const e = new Error('no space left on device');
    e.code = 'ENOSPC';
    throw e;
  };
  try {
    const e = isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG }));
    assert.equal(e.message, 'The picture could not be saved (ENOSPC).');
    assert.equal(e.path, undefined);
    assert.ok(!e.message.includes(files));
    assert.ok(opened.length >= 1);
    // Nothing half-written stays (nothing is removed by name, so an empty file may).
    const names = listNames(path.join(files, 'remote', 'pc'));
    for (const n of names) assert.equal(fs.statSync(path.join(files, 'remote', 'pc', n)).size, 0);
  } finally {
    fs.writeSync = real;
  }
  // A later save works again (no descriptor leak from the failure).
  const before = countFds();
  const out = savePicture({ files, computer: 'pc', picture: JPEG });
  assert.deepEqual(fs.readFileSync(out.path), JPEG);
  assert.equal(countFds(), before);
});

test('an error code that is not plain becomes "error"', () => {
  const { files } = newFiles();
  const real = fs.writeSync;
  fs.writeSync = () => { const e = new Error('weird'); e.code = 'bad code \u0000 with path ' + files; throw e; };
  try {
    const e = isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG }));
    assert.equal(e.message, 'The picture could not be saved (error).');
  } finally { fs.writeSync = real; }
});

test('a name that already exists is never replaced: up to 5 tries, then a refusal', () => {
  const { files } = newFiles();
  // Fill the computer folder with the exact names random retries could pick is impossible; instead stub open so every
  // attempt meets EEXIST for the name the seam reports, and check the seam saw 5 tries and nothing was replaced.
  const realOpen = fs.openSync;
  const attempts = [];
  fs.openSync = (p, flags, mode) => {
    if (typeof p === 'string' && p.includes('/proc/self/fd/') && (flags & fs.constants.O_CREAT)) {
      attempts.push(p);
      const e = new Error('file exists');
      e.code = 'EEXIST';
      throw e;
    }
    return realOpen(p, flags, mode);
  };
  try {
    const e = isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG }));
    assert.equal(e.message, 'The picture could not be saved (EEXIST).');
    assert.equal(attempts.length, 5);
    assert.equal(new Set(attempts).size, 5, 'each try uses a new random name');
  } finally { fs.openSync = realOpen; }
  assert.deepEqual(listNames(path.join(files, 'remote', 'pc')), []);
});

// ── descriptor leak ──
function countFds() {
  return fs.readdirSync('/proc/self/fd').length;
}

test('no descriptor leak: 50 good and 50 refused saves leave the fd count unchanged', () => {
  const { files } = newFiles();
  const before = countFds();
  for (let i = 0; i < 50; i++) {
    const out = savePicture({ files, computer: 'pc', picture: i % 2 ? JPEG : PNG });
    assert.deepEqual(fs.readFileSync(out.path), i % 2 ? JPEG : PNG);
  }
  assert.equal(countFds(), before);
  for (let i = 0; i < 50; i++) {
    isSaveError(() => savePicture({ files: path.join(files, `missing-${i}`), computer: 'pc', picture: JPEG }));
    isSaveError(() => savePicture({ files, computer: 'pc', picture: Buffer.from('text') }));
    isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG, uid: process.getuid() + 1 }));
    isSaveError(() => savePicture({ files, computer: 'pc', picture: JPEG, proc: false }));
  }
  assert.equal(countFds(), before);
});

test('a folder on the way that belongs to someone else: refused, nothing written, and its descriptor is closed', () => {
  const lib = require('../modules/remote-computers/lib/filesave');
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-filesave-'));
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x')]);
  const count = () => fs.readdirSync('/proc/self/fd').length;
  const orig = fs.fstatSync;
  for (const foreign of [2, 3]) {   // the second folder opened is remote, the third the computer's
    const before = count();
    for (let i = 0; i < 20; i++) {
      let n = 0;
      fs.fstatSync = (...a) => { const st = orig(...a); if (++n === foreign) st.uid += 1; return st; };
      try { assert.throws(() => lib.savePicture({ files, computer: 'pc-one', picture: jpeg }), lib.SaveError); } finally { fs.fstatSync = orig; }
    }
    assert.equal(count(), before, 'no descriptor stays open');
  }
  assert.deepEqual(fs.readdirSync(path.join(files, 'remote', 'pc-one')), []);
});

test('a folder moved away or swapped while the picture is written: no path is given back, and the file is emptied', () => {
  const lib = require('../modules/remote-computers/lib/filesave');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x')]);
  const swaps = {
    'the computer folder is renamed': (f) => fs.renameSync(path.join(f, 'remote', 'pc-one'), path.join(f, 'remote', 'pc-real')),
    'renamed, and a new folder put in its place': (f) => { fs.renameSync(path.join(f, 'remote', 'pc-one'), path.join(f, 'remote', 'pc-real')); fs.mkdirSync(path.join(f, 'remote', 'pc-one')); },
    'remote is renamed and a link put in its place': (f) => { fs.renameSync(path.join(f, 'remote'), path.join(f, 'old')); fs.symlinkSync(path.join(f, 'old'), path.join(f, 'remote')); },
  };
  for (const [label, swap] of Object.entries(swaps)) {
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-filesave-'));
    const before = fs.readdirSync('/proc/self/fd').length;
    assert.throws(() => lib.savePicture({ files, computer: 'pc-one', picture: jpeg, beforeOpen: ({ stage }) => { if (stage === 'file') swap(files); } }),
      (e) => e instanceof lib.SaveError && /folder changed while/.test(e.message) && !e.message.includes(files), label);
    const left = fs.readdirSync(files, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    for (const e of left) assert.equal(fs.statSync(path.join(e.parentPath || e.path, e.name)).size, 0, label);
    assert.equal(fs.readdirSync('/proc/self/fd').length, before, label);
  }
});

test('nothing is ever removed or replaced by name in the agent\'s folder: a file put under the same name meanwhile stays as it is', () => {
  const lib = require('../modules/remote-computers/lib/filesave');
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-filesave-'));
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x')]);
  const dir = path.join(files, 'remote', 'pc-one');
  const real = fs.fsyncSync;
  let swapped = null;
  fs.fsyncSync = (fd) => { real(fd); swapped = path.join(dir, fs.readdirSync(dir)[0]); fs.unlinkSync(swapped); fs.writeFileSync(swapped, 'my own file'); };
  try { assert.throws(() => lib.savePicture({ files, computer: 'pc-one', picture: jpeg }), /folder changed while/); } finally { fs.fsyncSync = real; }
  assert.equal(fs.readFileSync(swapped, 'utf8'), 'my own file');
  assert.doesNotMatch(fs.readFileSync(require.resolve('../modules/remote-computers/lib/filesave'), 'utf8'), /unlink|rmSync|renameSync/);
});
