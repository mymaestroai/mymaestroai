'use strict';
// The quiet "_Still working: picked up again after N steps._" line never becomes a summary (server helper, tasks-view report sentence, page card lines).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripQuietLine } = require('../lib/auto-continue-text');
const { firstSentenceOf } = require('../lib/tasks-view');
const { autoFirstLine } = require('../lib/ui-auto-turns');

const Q = '_Still working: picked up again after 1,200 steps._\n\n';
test('stripQuietLine drops only a leading quiet line', () => {
  assert.equal(stripQuietLine(Q + 'Real text'), 'Real text');
  assert.equal(stripQuietLine('Real\n' + Q), 'Real\n' + Q);
  assert.equal(stripQuietLine(42), 42);
});
test('report sentence and card line skip it', () => {
  assert.equal(firstSentenceOf(Q + 'The pipes are measured. More.'), 'The pipes are measured.');
  assert.equal(autoFirstLine(Q + '**Done** with the proof'), 'Done with the proof');
  assert.equal(autoFirstLine('_Still working: picked up again after 12 steps._'), '');
});
