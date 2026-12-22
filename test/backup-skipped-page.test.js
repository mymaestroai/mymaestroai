'use strict';
// The Backups page lines about folders a backup left out (app.js: bkSkippedHtml, bkSkippedRestoreNote) and the schedule
// dialog's switch. The helpers are sliced out of the page source so the whole page script never runs (it needs a browser).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const take = (re, what) => { const m = src.match(re); assert.ok(m, `${what} was not found in app.js`); return m[0]; };
const code = [
  take(/const bkSize = [^\n]*\n/, 'bkSize'),
  take(/const bkSkipSize = [^\n]*\n/, 'bkSkipSize'),
  take(/function bkSkippedHtml\(sf\) \{[\s\S]*?\n    \}\n/, 'bkSkippedHtml'),
  take(/function bkSkippedRestoreNote\(sf\) \{[\s\S]*?\n    \}\n/, 'bkSkippedRestoreNote'),
].join('\n');
const esc = (s) => String(s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const { bkSkippedHtml, bkSkippedRestoreNote } = new Function('esc', code + '\nreturn { bkSkippedHtml, bkSkippedRestoreNote };')(esc);

const sf = { folders: 6, bytes: 61e9, atLeast: false, markersIgnored: 0, top: [
  { path: 'home/workspaces/ana/.venv', why: 'a Python environment', bytes: 40e9 },
  { path: 'home/share/sim/run1', why: 'marked scratch (.nobackup)', bytes: 21e9, atLeast: true }] };

test('the last-backup line: count, size, a list behind "Show them", the smaller ones, friendly paths', () => {
  const h = bkSkippedHtml(sf);
  assert.match(h, /Skipped 6 folders that can be rebuilt or were marked scratch \(61\.0 GB\)/);
  assert.match(h, /<details><summary>Show them<\/summary>/);
  assert.match(h, /workspaces\/ana\/\.venv: a Python environment, 40\.0 GB/);
  assert.match(h, /share\/sim\/run1: marked scratch \(\.nobackup\), at least 21\.0 GB/);
  assert.ok(!h.includes('home/'), 'the leading home/ is dropped');
  assert.match(h, /and 4 smaller ones/);
  assert.match(bkSkippedHtml({ ...sf, folders: 1, top: [sf.top[0]], atLeast: true }), /Skipped 1 folder that can be rebuilt or was marked scratch \(at least 61\.0 GB\)/);
  assert.ok(!/smaller/.test(bkSkippedHtml({ ...sf, folders: 2 })));
});

test('nothing skipped: no line; ignored markers alone; every value escaped', () => {
  assert.equal(bkSkippedHtml(undefined), '');
  assert.equal(bkSkippedHtml({ folders: 0, bytes: 0, markersIgnored: 0, top: [] }), '');
  assert.match(bkSkippedHtml({ folders: 0, markersIgnored: 2, top: [] }), /2 markers were ignored because the folder is always backed up or the marker is a link\./);
  assert.match(bkSkippedHtml({ ...sf, markersIgnored: 1 }), /<\/details>/);
  assert.match(bkSkippedHtml({ ...sf, markersIgnored: 1 }), /1 marker was ignored/);
  const bad = bkSkippedHtml({ folders: 1, bytes: 5, top: [{ path: 'home/share/<img src=x>', why: '<b>x</b>', bytes: 5 }] });
  assert.ok(!bad.includes('<img') && !bad.includes('<b>x'));
});

test('the restore warning sentence, and the undo period it names matches the backup code', () => {
  assert.match(bkSkippedRestoreNote(sf), /^6 folders were left out of this backup because they can be rebuilt or were marked scratch \(61\.0 GB\)\. The restored setup won't have them: .* undo the restore within 7 days\.$/);
  assert.match(bkSkippedRestoreNote({ ...sf, folders: 1 }), /^1 folder was left out of this backup because it can be rebuilt/);
  assert.equal(bkSkippedRestoreNote({ folders: 0 }), '');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'backup', 'apply.js'), 'utf8'), /const UNDO_DAYS = 7;/);
  assert.match(src, /if \(rep\.skippedFolders && rep\.skippedFolders\.folders > 0\) notes\.push\(esc\(bkSkippedRestoreNote/);
});

test('the schedule dialog: the switch is on unless saved as false, and is sent as true or false', () => {
  assert.match(src, /id="bk-skip-rebuild"\$\{s0 !== false \? ' checked' : ''\}> Skip rebuildable and scratch folders<\/label>/);
  assert.match(src, /skipRebuildable: v\('bk-skip-rebuild'\)\.checked === true/);
  assert.match(src, /Leaves out Python environments, installed packages and caches, and folders your agents marked as scratch\. The agent that uses them makes them again\. Applies to every backup, not only the nightly one\. We recommend leaving this on\./);
});
