'use strict';
// The confirm card is async (lib/ui-confirm.js), so a caller that read its target AFTER the await could act on something else (the Files
// panel moved on while "Delete it?" was open). Every caller converted from window.confirm reads its target into local constants BEFORE the
// card opens and uses only those afterwards. This file: (1) runs the real filesDelete / shareRevokeClick / the sealed-browser row against a
// state that changes while the card is open; (2) checks, for every caller, that its captures come before the card and that the code after
// the card does not read the live state again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const APP = read('app.js'), MOB = read('mobile.js');

/** The text of one function: from its start marker to the end marker that follows it. */
function slice(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, 'start marker found: ' + start);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, 'end marker found: ' + end);
  return src.slice(a, b);
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));

// ── behaviour: the state changes while the card is open ───────────────────────────────────────────────────────────────────────────
test('desktop filesDelete: the Files panel moving on while the card is open does not retarget the delete', async () => {
  const src = slice(APP, 'async function filesDelete(i) {', '// ── share links (begin)');
  const make = new Function('filesState', 'filesUrl', 'filesJoin', 'confirmCard', 'filesApi', 'filesStatus', 'filesRefresh', src + '\nreturn filesDelete;');
  const state = { path: 'projects/a', entries: [{ name: 'old.txt', type: 'file' }, { name: 'keep', type: 'dir' }] };
  const calls = [], said = [];
  const card = deferred();
  const del = make(state, (r, q) => '/api/files' + r + '?path=' + q.path, (a, b) => (a ? a + '/' : '') + b,
    (q) => { said.push(q); return card.promise; }, async (url, init) => { calls.push({ url, method: init && init.method }); }, (m) => said.push(m), async () => {});
  const run = del(0);
  await tick();
  // while the card is open the panel goes to another folder with other entries
  state.path = 'elsewhere'; state.entries = [{ name: 'precious.txt', type: 'file' }, { name: 'old.txt', type: 'file' }];
  card.resolve(true);
  await run;
  assert.deepEqual(calls, [{ url: '/api/files?path=projects/a/old.txt', method: 'DELETE' }], 'the delete went to the file the card named');
  assert.match(said[0], /Delete "old\.txt"\?/);
  assert.ok(said.some((m) => m === 'Deleted "old.txt"'), 'the status line names the file the card named');
});

test('desktop filesDelete: answering no does nothing', async () => {
  const src = slice(APP, 'async function filesDelete(i) {', '// ── share links (begin)');
  const make = new Function('filesState', 'filesUrl', 'filesJoin', 'confirmCard', 'filesApi', 'filesStatus', 'filesRefresh', src + '\nreturn filesDelete;');
  const calls = [];
  await make({ path: 'a', entries: [{ name: 'x', type: 'file' }] }, () => 'u', (a, b) => a + b, async () => false, async () => { calls.push(1); }, () => {}, async () => {})(0);
  assert.equal(calls.length, 0);
});

for (const [label, SRC, startMark, endMark] of [
  ['desktop', APP, 'function shareRevokeClick(btn, revoke) {', 'async function shareLinksListFill'],
  ['phone', MOB, 'function shareRevokeClick(btn, revoke) {', 'async function shareLinksListFill'],
]) {
  test(label + ' shareRevokeClick: the link id is the one on the button when it was pressed, not when the card closes', async () => {
    const src = slice(SRC, startMark, endMark);
    const make = new Function('hubConfirm', 'hubRecommend', 'setTimeout', 'clearTimeout', src + '\nreturn shareRevokeClick;');
    const card = deferred();
    const revoked = [];
    const click = make({ yesNo: () => card.promise }, undefined, () => 0, () => {});
    const btn = { dataset: { id: 'link-1' }, disabled: false };
    const run = click(btn, (id) => { revoked.push(id); });
    await tick();
    btn.dataset.id = 'link-2';   // the list was redrawn under the open card
    card.resolve(true);
    await run;
    assert.deepEqual(revoked, ['link-1']);
    assert.equal(btn.disabled, true);
  });
}

test('agent card: the sealed-browser switch waits for the card (a no leaves it off, and nothing is sent)', async () => {
  const A = require('../lib/ui-agent-card-access.js');
  const row = A.ROWS['OPT-1122'];
  assert.ok(row && typeof row.save === 'function');
  for (const [answer, sent] of [[false, 0], [true, 1]]) {
    const patches = [];
    const card = deferred();
    const ctx = { name: 'torque', win: { hubConfirm: { yesNo: () => card.promise } }, patch: async (b) => { patches.push(b); return { ok: true }; } };
    const p = row.save({ name: 'torque', browser: false }, true, ctx);
    await tick();
    assert.equal(patches.length, 0, 'nothing is sent while the card is open');
    card.resolve(answer);
    const r = await p;
    assert.equal(patches.length, sent);
    if (!answer) assert.equal(r.declined, true);
    else assert.deepEqual(patches[0], { browser: true });
  }
});

// ── source order, caller by caller ────────────────────────────────────────────────────────────────────────────────────────────────
// [file, source, function start, function end, captured pattern(s) that must appear before the card, live reads that must NOT follow it]
const CALLERS = [
  ['app.js filesDelete', APP, 'async function filesDelete(i) {', '// ── share links (begin)', [/const name = e\.name, isDir/, /const targetUrl = filesUrl\(/], [/filesState\.path/, /e\.name/, /e\.type/]],
  ['app.js shareRevokeClick', APP, 'function shareRevokeClick(btn, revoke) {', 'async function shareLinksListFill', [/const linkId = btn\.dataset\.id/], [/return revoke\(btn\.dataset\.id\);\n\s*\}\)\(\)/]],
  ['app.js bkFinishRotation', APP, 'async function bkFinishRotation(', 'body.innerHTML = `<h3>', [/const rotOld = secrets\.old, rotNewPw = secrets\.newBackupPassword, rotAuth = secrets\.auth/], [/secrets\./]],
  ['app.js bkDecide', APP, 'async function bkDecide(', '// Step-up:', [/const heldId = h\.id/], [/h\.id/, /bkState/]],
  ['app.js postRestart', APP, 'async function postRestart() {', 'return { r, d };', [/const jobIds = \(d\.jobs \|\| \[\]\)\.map/], [/d\.jobs/]],
  ['app.js uploads (filesUploadFiles)', APP, 'async function filesUploadFiles(', 'async function uploadFileForChat', [/const dir = filesState\.path/, /const existing = new Set/], [/filesState\.path/]],
  ['app.js walletAct create', APP, "if (action === 'create') {", "if (action === 'import') {", [/newName = v\('w-name'\), newCap = v\('w-cap'\)/], [/name: v\(/, /fundingCapUsd: tier === 'open' \? v\(/]],
  ['app.js walletAct import', APP, "if (action === 'import') {", "if (action === 'reveal') {", [/impName = v\('w-import-name'\), impIndex = v\('w-import-index'\), impCap = v\('w-cap'\)/], [/name: v\(/, /index: v\(/, /fundingCapUsd: tier === 'open' \? v\(/]],
  ['app.js runGitSync', APP, 'async function runGitSync(force) {', 'for (const id of', [/const channel = force === 'rewrite' \|\| asideOnly \? null : gsChosenChannel\(\)/], [/gsChosenChannel\(\)/]],
  ['app.js teamSetupUndo', APP, 'async function teamSetupUndo(which) {', 'const body = queue.shift();', [/const whichId = which && which\.id/], [/which\.id/]],
  ['app.js newSession', APP, 'async function newSession(chatId) {', "appendMessage(chatId, 'system', 'New session started", [/const sessionAgent = chat\.agent/], [/chat\.agent/]],
  ['mobile.js teamSetupUndo', MOB, 'async function teamSetupUndo(which) {', 'const body = queue.shift();', [/const whichId = which && which\.id/], [/which\.id/]],
  ['mobile.js update aside button', MOB, "if (canAside) $('upd-force').addEventListener(", '\n  const go = $(', [/const channel = asideOnly \? null : chosen\(\)/], [/chosen\(\)\) *,\s*true/, /runUpdateFromPhone\(asideOnly \? null : chosen\(\)/]],
  ['mobile.js restart busy jobs', MOB, 'const d = await r.json().catch(() => null);\n      if (!(d && d.needsConfirm)) break;', 'if (!r.ok) { toast(`Restart refused', [/const jobIds = \(d\.jobs \|\| \[\]\)\.map/], [/d\.jobs/]],
  ['mobile.js filesUpload', MOB, 'async function filesUpload(fileList) {', '  done++;', [/const dir = filesState\.path/], [/filesState\.path/]],
  ['mobile.js file delete', MOB, "if (act === 'delete') {", '\n}\nasync function filesMkdir', [/const delName = entry\.name, delRel = rel;/], [/filesUrl\('', \{ path: rel \}\)/, /Deleted "\$\{entry\.name\}"/]],
  ['mobile.js shareRevokeClick', MOB, 'function shareRevokeClick(btn, revoke) {', 'async function shareLinksListFill', [/const linkId = btn\.dataset\.id/], [/return revoke\(btn\.dataset\.id\);\n\s*\}\)\(\)/]],
  ['modules.html removeModule', read('modules.html'), 'async function removeModule(btn) {', '\n}\n', [/const moduleId = current\.id, moduleName = current\.name/], [/current\./]],
  ['tiger-team.html reconcileUnknownOutcomes', read('tiger-team.html'), 'async function reconcileUnknownOutcomes() {', 'addSystemMsg(\'Verified outcomes recorded', [/const sessionId = tigerTeamId/], [/tigerTeamId/]],
  ['ui-agent-card.js saveEditor', read('lib/ui-agent-card.js'), 'async function saveEditor(rec, def) {', 'ed.gen++; ed.open = false', [/const text = ed\.text;/], [/ed\.text/]],
  ['ui-agent-card.js remove button', read('lib/ui-agent-card.js'), "b.addEventListener('click', async () => {", 'close(false);', [/const target = inst\.agent;/], [/def\.save\(inst\.agent/]],
  ['ui-agent-card-more.js record delete', read('lib/ui-agent-card-more.js'), "del.addEventListener('click', async () => {", 'recChosen.delete(ctx.name)', [/const recName = cur\.name;/], [/cur\.name\)\);/, /Could not delete ' \+ cur\.name/]],
];
const CARD_CALL = /confirmCard\(|askRow\(|askYesNo\(|hubConfirm\.yesNo\(|await ask\(/;

for (const [label, src, start, end, captures, banned] of CALLERS) {
  test('captured before the card: ' + label, () => {
    const text = slice(src, start, end);
    const at = text.search(CARD_CALL);
    assert.ok(at >= 0, 'the function opens a card');
    const before = text.slice(0, at), after = text.slice(at);
    for (const re of captures) assert.match(before, re, 'captured before the card opens: ' + re);
    for (const re of banned) assert.doesNotMatch(after.replace(/^[^\n]*\n/, ''), re, 'not read again after the card: ' + re);
  });
}

test('callers that need no capture (nothing is read after the card that the card did not name)', () => {
  // Documented here so a new caller is looked at: these take their target as a parameter / a constant question.
  const names = ['signOutEverywhere', 'updateNow', 'haltHub', 'resumeHub', 'restartHub'];
  for (const n of names) assert.ok(APP.includes('function ' + n), n + ' exists');
  // the settings saver (lib/ui-settings-groups.js) builds its patch before asking and posts that patch
  const sg = read('lib/ui-settings-groups.js');
  const ask = sg.indexOf('await deps.confirm(');
  assert.ok(sg.lastIndexOf('const patch = p5cPatch(', ask) > 0, 'patch is built before the card');
  assert.match(sg.slice(ask), /deps\.post\(patch\)/);
});

test('every converted caller in app.js / mobile.js is covered: no confirmCard call is added without being listed or reviewed', () => {
  const count = (s) => (s.match(/confirmCard\(/g) || []).length;
  // Reviewed set: app.js 31 (the helper's own definition included), mobile.js 14. A new call site fails this until its caller is
  // reviewed for reads after the await and listed in CALLERS (or in the "no capture needed" note above).
  assert.equal(count(APP), 31);
  assert.equal(count(MOB), 14);
});
