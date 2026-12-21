'use strict';
// The Start/Stop buttons on a room card (modules/app-rooms/ui/app.js, actionButtons): the blue primary marks the one
// live choice, and the other button is plain and off. The function is sliced out of the page source so the whole IIFE
// never runs (it needs a browser); the guard on the export hook keeps the slice honest: no hook means nothing to test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'modules', 'app-rooms', 'ui', 'app.js');
const src = fs.readFileSync(APP, 'utf8');

// Slice out the pure function without a browser: from 'function actionButtons' to the line after its body, plus the export guard.
const m = src.match(/function actionButtons\(stateText\) \{[\s\S]*?\n  \}\n/);
assert.ok(m, 'actionButtons was not found in ui/app.js');
const guard = src.match(/if \(typeof module !== 'undefined' && module\.exports\) module\.exports = \{ actionButtons: actionButtons \};/);
assert.ok(guard, 'ui/app.js no longer has the node export hook for actionButtons; the slice would not load');
const actionButtons = new Function(m[0] + '\nreturn actionButtons;')();

test('Program running: Start is a plain disabled button, Stop is the plain enabled one', () => {
  const a = actionButtons('Program running');
  assert.equal(a.start.cls, '');
  assert.equal(a.start.off, true);
  assert.equal(a.start.enabled, false);
  assert.equal(a.stop.cls, '');
  assert.equal(a.stop.off, false);
  assert.equal(a.stop.enabled, true);
});

test('Running: Start is the blue primary and enabled, Stop is plain and disabled', () => {
  const a = actionButtons('Running');
  assert.equal(a.start.cls, 'primary');
  assert.equal(a.start.off, false);
  assert.equal(a.start.enabled, true);
  assert.equal(a.stop.cls, '');
  assert.equal(a.stop.off, true);
  assert.equal(a.stop.enabled, false);
});

test('Stopped: same as Running, Start is the blue primary', () => {
  const a = actionButtons('Stopped');
  assert.equal(a.start.cls, 'primary');
  assert.equal(a.start.enabled, true);
  assert.equal(a.stop.off, true);
  assert.equal(a.stop.enabled, false);
});

test('Unknown: both buttons are plain and enabled', () => {
  const a = actionButtons('Unknown');
  assert.equal(a.start.cls, '');
  assert.equal(a.start.off, false);
  assert.equal(a.start.enabled, true);
  assert.equal(a.stop.cls, '');
  assert.equal(a.stop.off, false);
  assert.equal(a.stop.enabled, true);
});
