'use strict';
// lib/recommend.js: clean() and fromYesNo() (pure, offline).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/recommend.js');

test('clean matches the choice case-insensitively and trimmed, and keeps the option spelling', () => {
  const r = R.clean({ choice: '  turn ON ', why: 'It   saves\ntime.' }, ['Leave as is', 'Turn on']);
  assert.deepEqual(r, { choice: 'Turn on', label: 'Turn on', why: 'It saves time.' });
});

test('clean: unknown choice, bad shapes and empty choice give null', () => {
  assert.strictEqual(R.clean({ choice: 'Maybe', why: 'x' }, ['Yes', 'No']), null);
  assert.strictEqual(R.clean(null, ['Yes']), null);
  assert.strictEqual(R.clean('Yes', ['Yes']), null);
  assert.strictEqual(R.clean({ choice: '', why: 'x' }, ['Yes']), null);
  assert.strictEqual(R.clean({ choice: 5 }, ['5']), null);
  assert.strictEqual(R.clean([], ['Yes']), null);
});

test('clean: an open question (no options) keeps the free answer', () => {
  assert.deepEqual(R.clean({ choice: '  Yes  please ', why: 'b' }, []), { choice: 'Yes please', label: 'Yes please', why: 'b' });
  assert.strictEqual(R.clean({ choice: '   ', why: 'b' }, []), null);
});

test('clean: a missing why is the empty string', () => {
  assert.deepEqual(R.clean({ choice: 'Yes' }, ['Yes', 'No']), { choice: 'Yes', label: 'Yes', why: '' });
});

test('clean: why is cut at 200 characters on a word boundary with an ellipsis', () => {
  const why = 'word '.repeat(80);
  const r = R.clean({ choice: 'Yes', why }, ['Yes']);
  assert.ok(r.why.length <= R.WHY_MAX);
  assert.ok(r.why.endsWith('…'));
  assert.doesNotMatch(r.why, /\s…$/);
  assert.match(r.why.slice(0, -1), /^(word )*word$/);
  assert.strictEqual(R.WHY_MAX, 200);
  const exact = 'a'.repeat(200);
  assert.strictEqual(R.clean({ choice: 'Yes', why: exact }, ['Yes']).why, exact);
  assert.ok(R.clean({ choice: 'Yes', why: 'b'.repeat(500) }, ['Yes']).why.length <= 200);
});

test('clean: a fixed change card shows yesLabel / noLabel as the label, the choice stays Confirm / Cancel', () => {
  const o = { fixed: true, yesLabel: 'Yes, change it', noLabel: 'No, leave it' };
  assert.deepEqual(R.clean({ choice: 'confirm', why: 'ok' }, ['Confirm', 'Cancel'], o), { choice: 'Confirm', label: 'Yes, change it', why: 'ok' });
  assert.deepEqual(R.clean({ choice: 'Cancel', why: 'ok' }, ['Confirm', 'Cancel'], o), { choice: 'Cancel', label: 'No, leave it', why: 'ok' });
  assert.strictEqual(R.clean({ choice: 'Confirm' }, ['Confirm', 'Cancel'], { yesLabel: 'Go' }).label, 'Confirm', 'not fixed: label = choice');
});

test('clean takes option objects with a label too', () => {
  assert.strictEqual(R.clean({ choice: 'b' }, [{ label: 'A' }, { label: 'B' }]).choice, 'B');
});

test('fromYesNo maps yes / no to the card buttons', () => {
  const o = { yes: 'Turn on', no: 'Leave as is', options: ['Leave as is', 'Turn on'] };
  assert.deepEqual(R.fromYesNo('yes', 'Helps sam.', o), { choice: 'Turn on', label: 'Turn on', why: 'Helps sam.' });
  assert.deepEqual(R.fromYesNo(' NO ', 'Not needed.', o), { choice: 'Leave as is', label: 'Leave as is', why: 'Not needed.' });
  assert.strictEqual(R.fromYesNo('maybe', 'x', o), null);
  assert.strictEqual(R.fromYesNo(undefined, 'x', o), null);
  assert.strictEqual(R.fromYesNo('yes', 'x', { options: ['A'] }), null);
  const fixed = { yes: 'Confirm', no: 'Cancel', options: ['Confirm', 'Cancel'], fixed: true, yesLabel: 'Yes, do it', noLabel: 'No, leave it' };
  assert.strictEqual(R.fromYesNo('yes', 'y', fixed).label, 'Yes, do it');
  assert.strictEqual(R.fromYesNo('no', 'n', fixed).label, 'No, leave it');
});
