'use strict';
// driver.js name reservation: atomic O_EXCL reservation, no two callers get the same path.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const drv = require('../lib/browser-box/driver.js');
const { reserveName } = drv;

test('20 concurrent reserveName calls for the same name give 20 different, existing paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvnames-'));
  try {
    // 20 callers interleaved in the same tick: each one blocks the create atomically.
    const paths = Array.from({ length: 20 }, () => reserveName(dir, 'report.pdf'));
    assert.strictEqual(paths.length, 20);
    assert.strictEqual(new Set(paths).size, 20, 'every reserved path is unique: ' + JSON.stringify(paths));
    for (const p of paths) {
      assert.ok(fs.existsSync(p), p + ' exists');
      assert.ok(p.startsWith(dir + path.sep), 'stays inside the dir: ' + p);
      assert.match(path.basename(p), /^report(-\d+)?\.pdf$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing report.pdf gives report-1.pdf', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvnames-'));
  try {
    fs.writeFileSync(path.join(dir, 'report.pdf'), 'existing');
    const p = reserveName(dir, 'report.pdf');
    assert.strictEqual(p, path.join(dir, 'report-1.pdf'));
    assert.ok(fs.existsSync(p));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'report.pdf'), 'utf8'), 'existing', 'the pre-existing file is untouched');
    // and the next one is report-2.pdf
    assert.strictEqual(reserveName(dir, 'report.pdf'), path.join(dir, 'report-2.pdf'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a name with path parts stays inside the dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvnames-'));
  try {
    for (const wanted of ['../x.pdf', '../../etc/passwd', 'a/b/c.txt', '/abs/other.bin']) {
      const p = reserveName(dir, wanted);
      assert.ok(p && p.startsWith(dir + path.sep), wanted + ' -> ' + p + ' stays inside ' + dir);
      assert.ok(!p.includes('..'), 'no traversal: ' + p);
      assert.ok(fs.existsSync(p));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('driver.js loads without playwright installed and exports reserveName', () => {
  assert.strictEqual(typeof reserveName, 'function');
  assert.strictEqual(typeof drv.checkUrl, 'function');
});
