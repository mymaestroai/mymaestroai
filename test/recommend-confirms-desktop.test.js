'use strict';
// app.js (desktop): no decision window.confirm is left except the page-reload guard (design 8c), every replaced prompt goes through
// confirmCard (lib/ui-confirm.js) with a recommendation whose words live in hubRecommend.DEFAULTS, and the update card and the resume
// popup carry the recommendation line and mark. Source-level checks plus the DEFAULTS words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RC = require('../lib/ui-recommend.js');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const codeLines = app.split('\n').map((l, i) => ({ n: i + 1, t: l })).filter((l) => !/^\s*\/\//.test(l.t));

test('no decision window.confirm / confirm( is left in app.js except the page-reload guard (createAppReloader)', () => {
  const hits = codeLines.filter((l) => /(?<![\w$.])(?:(?:window|globalThis)\.)?confirm\s*\(/.test(l.t));   // confirmCard( does not match: the name must end at the parenthesis
  // The one exception kept on purpose: reload() must return at once (lib/ui-reload.js), so its question stays the native one.
  assert.equal(hits.length, 1, hits.map((h) => h.n + ': ' + h.t.trim()).join('\n'));
  assert.match(hits[0].t, /confirm:\s*\(q\)\s*=>\s*window\.confirm\(q\)/);
  const around = app.slice(app.lastIndexOf('function reloadApp()', app.indexOf(hits[0].t)), app.indexOf(hits[0].t));
  assert.match(around, /createAppReloader\(/);
});

test('the text prompts (a value, not a decision) stay as they are', () => {
  const prompts = codeLines.filter((l) => /(?:=|return|!)\s*(?:window\.)?prompt\s*\(/.test(l.t));
  assert.deepEqual(prompts.map((p) => (/Name of the new folder|New name for|Deactivate/.exec(p.t) || [])[0]), ['Name of the new folder', 'New name for', 'Deactivate']);
});

const calls = codeLines.filter((l) => /confirmCard\(/.test(l.t) && !/function confirmCard\(/.test(l.t));

test('every replaced site passes a key of the DEFAULTS table and the recommended button, and they agree', () => {
  assert.ok(calls.length >= 30, 'sites: ' + calls.length);
  for (const l of calls) {
    const m = /, '([A-Za-z]+)', '(yes|no)'(?:, \{[^]*\})?\)/.exec(l.t);
    assert.ok(m, `line ${l.n} has no key + recommended button: ${l.t.trim().slice(0, 140)}`);
    const w = RC.DEFAULTS[m[1]];
    assert.ok(w && typeof w === 'object', `line ${l.n}: no DEFAULTS.${m[1]}`);
    assert.equal(w.choice, m[2], `line ${l.n}: ${m[1]} recommends ${w.choice} in the table`);
  }
  const seen = new Set(calls.map((l) => /, '([A-Za-z]+)', '(?:yes|no)'/.exec(l.t)[1]));
  for (const k of ['signOutAll', 'backupDeleteOld', 'backupBusy', 'backupRunHistory', 'restartBusyJobs', 'restartNow', 'fileDelete', 'fileReplace', 'jobStop', 'taskDelete', 'taskCancel', 'taskRunNow', 'taskAdopt', 'passkeyRemove', 'tradeAuthorize', 'walletOpen', 'gitAside', 'updateBusy', 'connectorDelete', 'groupDelete', 'teamLinesRemove', 'modelSwitchError', 'modelSwitchFailed', 'stopAll', 'resumeAll', 'newSession', 'settingDestination']) assert.ok(seen.has(k), 'unused or missing: ' + k);
});

test('confirmCard: the helper uses hubConfirm.yesNo and the table\'s why; buttons carry their own words', () => {
  const i = app.indexOf('function confirmCard(');
  const body = app.slice(i, app.indexOf('\n    }', i));
  assert.match(body, /hubConfirm\.yesNo\(question,/);
  assert.match(body, /hubRecommend\.DEFAULTS/);
  for (const l of calls) assert.match(l.t, /\{ yes: '/, `line ${l.n}: the yes button has its own words`);
});

test('the callers that were synchronous are now async (the await sits in an async function)', () => {
  for (const f of ['cxDelete', 'cxGroupDelete', 'restartHub', 'postRestart', 'haltHub', 'resumeHub', 'newSession', 'signOutEverywhere', 'testBeforeSwitch', 'teamSetupUndo', 'bkDecide', 'filesDelete', 'jobsAct', 'schedAct', 'walletPasskeyAct', 'updateNow', 'runGitSync']) {
    assert.match(app, new RegExp('async function ' + f + '\\('), f);
  }
  // lib/ui-settings-groups.js awaits the (now asynchronous) page confirm
  assert.match(fs.readFileSync(path.join(root, 'lib/ui-settings-groups.js'), 'utf8'), /await deps\.confirm\(/);
});

test('update card and resume popup: the recommendation line and the mark, computed from what the page knows', () => {
  const uc = app.slice(app.indexOf('function showUpdateCard()'), app.indexOf('async function updateLater()'));
  assert.match(uc, /hubRecommend\.el\(rec, document\)/);
  assert.match(uc, /hubRecommend\.mark\(btns, rec\)/);
  assert.match(uc, /s\.blocked \? 'updateCardBlocked' : s\.security \? 'updateCardSecurity' : busy\.length \? 'updateCardBusy' : 'updateCardQuiet'/);
  const rp = app.slice(app.indexOf('function showResumePopup('), app.indexOf('function setupConfigListeners('));
  assert.match(rp, /hubRecommend\.el\(resumeRec, document\)/);
  assert.match(rp, /hubRecommend\.mark\(\[noBtn, yesBtn\], resumeRec\)/);
  assert.match(rp, /resumeAfterRestart/);
  assert.match(rp, /resumeNothing/);
  // each choice of the update card names a real button
  for (const k of ['updateCardQuiet', 'updateCardBusy', 'updateCardSecurity', 'updateCardBlocked']) assert.ok(['now', 'later', 'details'].includes(RC.DEFAULTS[k].choice), k);
  assert.ok(['resume', 'dismiss'].includes(RC.DEFAULTS.resumeAfterRestart.choice) && RC.DEFAULTS.resumeNothing.choice === 'dismiss');
});

test('DEFAULTS words of these prompts: plain words, one sentence, at most 200 characters, no agent names, no markup', () => {
  const keys = new Set(calls.map((l) => /, '([A-Za-z]+)', '(?:yes|no)'/.exec(l.t)[1]));
  for (const k of ['updateCardQuiet', 'updateCardBusy', 'updateCardSecurity', 'updateCardBlocked', 'resumeAfterRestart', 'resumeNothing']) keys.add(k);
  for (const k of keys) {
    const w = RC.DEFAULTS[k];
    assert.ok(w && typeof w.choice === 'string' && typeof w.why === 'string', k);
    assert.ok(w.why.length > 10 && w.why.length <= RC.WHY_MAX, `${k}: ${w.why.length}`);
    assert.equal(w.why, w.why.replace(/\s+/g, ' ').trim(), k);
    assert.doesNotMatch(w.why, /maestro|harbor|quill|claude|codex|[<>{}`]|\bOPT-\d/i, k);
    assert.match(w.why, /[.!?]$/, k);
  }
});
