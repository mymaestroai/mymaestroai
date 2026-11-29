'use strict';
// Build team polish 3c: repairStoreAtStart keeps a damaged held-message store aside (_moveAside: a hard link to a timestamped name, then
// the old name removed). When the link worked but removing the old file failed, the log line said "could not be set aside" (as if no
// copy existed) and the copy was left unmentioned. Now it says truthfully that a copy was made and the old file could not be removed,
// and never that the store was moved or that an empty list was started. Offline: a throwaway folder, fs.unlinkSync stubbed to throw.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const I = require('../lib/sdk-interject.js');

const NOW = () => Date.UTC(2026, 10, 28, 22, 15, 0);
const STAMP = '20261128T221500Z';

function damagedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interject-aside-'));
  const file = path.join(dir, 'pending-interjections.json');
  fs.writeFileSync(file, '{ not json');
  return { dir, file };
}

test('3c: the copy is made but the old file cannot be removed: the log says "copied to <name>, but the old file could not be removed", never moved', () => {
  const { dir, file } = damagedStore();
  const lines = [];
  const real = fs.unlinkSync;
  fs.unlinkSync = (p) => { if (p === file) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); return real(p); };
  let out;
  try { out = I.repairStoreAtStart(file, { now: NOW, log: (m) => lines.push(m) }); }
  finally { fs.unlinkSync = real; }
  const copy = `${file}.unreadable-${STAMP}`;
  assert.strictEqual(out, null, 'nothing was moved: the store is still the damaged file');
  assert.ok(fs.existsSync(file), 'the old file is still there');
  assert.ok(fs.existsSync(copy), 'the copy exists');
  assert.strictEqual(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], new RegExp(`copied to ${copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, but the old file could not be removed \\(EPERM\\)`));
  assert.doesNotMatch(lines[0], /could not be set aside|kept a copy at .* and started an empty list|\bmoved\b/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('3c: a move that goes through still says it kept a copy and started an empty list (unchanged)', () => {
  const { dir, file } = damagedStore();
  const lines = [];
  const out = I.repairStoreAtStart(file, { now: NOW, log: (m) => lines.push(m) });
  assert.strictEqual(out, `${file}.unreadable-${STAMP}`);
  assert.ok(!fs.existsSync(file) && fs.existsSync(out));
  assert.deepStrictEqual(lines, [`[interject] the saved held messages could not be read; kept a copy at ${out} and started an empty list`]);
  fs.rmSync(dir, { recursive: true, force: true });
});
