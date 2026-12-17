'use strict';
// The "Continue" button under a reply that stopped after too many automatic continuations: both pages handle the live
// auto_continue_stopped event and the saved autoContinueStopped on a redraw, and send the word "continue". Source-text checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
const lib = fs.readFileSync(path.join(root, 'lib', 'ui-claude-signin.js'), 'utf8');

test('desktop: the live event is handled in every stream reader that handles claude_signin', () => {
  const signins = (app.match(/\boc\d?\.type === 'claude_signin'/g) || []).length;
  const stops = (app.match(/\boc\d?\.type === 'auto_continue_stopped'/g) || []).length;
  assert.ok(signins >= 3);
  assert.equal(stops, signins);
  assert.match(app, /oc2\.type === 'auto_continue_stopped'\) \{ showAutoContinueStopped\(chatId, oc2, true\)/, 'the one-to-one reader sends');
});

test('desktop: a saved reply with autoContinueStopped (0 = the setting is off, N = the guard) is redrawn, active only on the newest reply', () => {
  assert.match(app, /Number\.isInteger\(msg\.autoContinueStopped\) && msg\.autoContinueStopped >= 0/);
  assert.match(app, /paintAutoContinueButton\(chatId, document\.getElementById\(hid\), history\.findLastIndex\(/);
});

test('desktop: the button says Continue and sends "continue" through the page\'s own solo send, then goes away', () => {
  const fn = app.slice(app.indexOf('function paintAutoContinueButton'), app.indexOf('function showAutoContinueStopped'));
  assert.match(fn, /ClaudeSignin\.actionButton\(wrap, 'Continue'/);
  assert.match(fn, /wrap\.remove\(\)/);
  assert.match(fn, /sendSoloMessage\(chatId, 0, \{ fallback: \{ text: 'continue' \} \}\)/);
  assert.match(fn, /bubble\.dataset\.autoContinue/, 'one button per reply');
  assert.match(fn, /isGroup/, 'one-to-one chats only');
});

test('phone: the live event, the replay on a new bubble and the redraw', () => {
  assert.match(mob, /case 'auto_continue_stopped':/);
  assert.match(mob, /rec\.autoContinueStopped = /);
  assert.match(mob, /if \(Number\.isInteger\(rec\.autoContinueStopped\)\) paintAutoContinueButton\(b\.el, true\)/);
  assert.match(mob, /Number\.isInteger\(m\.autoContinueStopped\) && m\.autoContinueStopped >= 0/);
});

test('phone: the button says Continue and sends "continue" to the same agent through sendMessage, then goes away', () => {
  const fn = mob.slice(mob.indexOf('function paintAutoContinueButton'), mob.indexOf('function paintClaudeSigninNotice'));
  assert.match(fn, /ClaudeSignin\.actionButton\(wrap, 'Continue'/);
  assert.match(fn, /wrap\.remove\(\)/);
  assert.match(fn, /sendMessage\(\{ agent, text: 'continue', userEl \}\)/);
  assert.match(fn, /bubbleEl\.dataset\.autoContinue/, 'one button per reply');
});

test('the shared button is a real, keyboard-reachable button with a visible focus ring', () => {
  assert.match(lib, /function actionButton\(parent, label, onClick\)/);
  assert.match(lib, /actionButton, _reset/);
  assert.match(lib, /\.cs-btn:focus-visible\{outline:/);
  assert.match(lib, /b\.type = 'button'/);
});
