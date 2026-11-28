'use strict';
// The notice that replaces a chat tab opening by itself (lib/ui-owner-notices.js): the rules, and that the desktop and
// phone pages carry byte-identical copies of the helpers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const N = require('../lib/ui-owner-notices');

const BEGIN = '// ── owner notices helpers (begin) ──';
const END = '// ── owner notices helpers (end) ──';
function between(src) {
  const a = src.indexOf(BEGIN), b = src.indexOf(END);
  assert.ok(a >= 0 && b > a, 'markers present');
  const lines = src.slice(a + BEGIN.length, b).split('\n');
  const indent = (lines.find((l) => l.trim()) || '').match(/^\s*/)[0];
  return lines.map((l) => (indent && l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n').trim();
}
const root = path.join(__dirname, '..');

test('the desktop and phone pages carry the same helpers as lib/ui-owner-notices.js', () => {
  const lib = between(fs.readFileSync(path.join(root, 'lib', 'ui-owner-notices.js'), 'utf8'));
  assert.strictEqual(between(fs.readFileSync(path.join(root, 'app.js'), 'utf8')), lib, 'app.js copy');
  assert.strictEqual(between(fs.readFileSync(path.join(root, 'mobile.js'), 'utf8')), lib, 'mobile.js copy');
});

test('one entry per agent and kind; a newer one keeps the place; at most max', () => {
  let l = N.ownerNoticeAdd([], { agent: 'hazel', label: 'Hazel', kind: 'reply', turnId: 't1', at: 1 });
  l = N.ownerNoticeAdd(l, { agent: 'birch', label: 'Birch', kind: 'reply', turnId: 't2', at: 2 });
  l = N.ownerNoticeAdd(l, { agent: 'hazel', label: 'Hazel', kind: 'reply', turnId: 't3', at: 3 });
  assert.deepStrictEqual(l.map((x) => [x.agent, x.turnId]), [['hazel', 't3'], ['birch', 't2']]);
  l = N.ownerNoticeAdd(l, { agent: 'hazel', label: 'Hazel', kind: 'question', turnId: 'q1', at: 4 });
  assert.strictEqual(l.length, 3, 'a question and a reply from the same agent are two entries');
  let many = [];
  for (let i = 0; i < 25; i++) many = N.ownerNoticeAdd(many, { agent: `a${i}`, kind: 'reply' }, 20);
  assert.strictEqual(many.length, 20);
  assert.strictEqual(many[0].agent, 'a5', 'the oldest go first');
  assert.deepStrictEqual(N.ownerNoticeAdd([], { label: 'x' }), [], 'no agent: nothing added');
  assert.strictEqual(N.ownerNoticeAdd([], { agent: 'elm' })[0].label, 'elm', 'label falls back to the name');
});

test('two questions from one agent are two entries; answering one clears only that one (review r2)', () => {
  let l = N.ownerNoticeAdd([], { agent: 'hazel', kind: 'question', turnId: 'q1' });
  l = N.ownerNoticeAdd(l, { agent: 'hazel', kind: 'question', turnId: 'q2' });
  assert.deepStrictEqual(l.map((x) => x.turnId), ['q1', 'q2']);
  assert.strictEqual(N.ownerNoticeText(l).text, '2 questions need your answer');
  l = N.ownerNoticeClearTurn(l, 'q1');
  assert.deepStrictEqual(l.map((x) => x.turnId), ['q2'], 'the second question still needs an answer');
  assert.strictEqual(N.ownerNoticeAdd(l, { agent: 'hazel', kind: 'question', turnId: 'q2', label: 'Hazel' }).length, 1, 'the same question again replaces itself');
});

test('the storage key belongs to one account; an install without accounts has its own; unknown gives none (review r2, r3)', () => {
  assert.strictEqual(N.ownerNoticeKey({ user: { id: 'u_1' }, accounts: true }), 'hub-for-you:u_1');
  assert.strictEqual(N.ownerNoticeKey({ user: { id: 42 } }), 'hub-for-you:42');
  assert.notStrictEqual(N.ownerNoticeKey({ user: { id: 'u_1' } }), N.ownerNoticeKey({ user: { id: 'u_2' } }));
  assert.strictEqual(N.ownerNoticeKey({ user: null, accounts: false }), 'hub-for-you:no-accounts', 'the one owner of an install without accounts keeps the notice across a reload');
  assert.strictEqual(N.ownerNoticeKey({ user: null, accounts: true }), '', 'accounts exist but nobody is known: nothing is read or written');
  assert.strictEqual(N.ownerNoticeKey({ user: null }), '', 'accounts not said: nothing');
  assert.strictEqual(N.ownerNoticeKey(null), '');
  assert.strictEqual(N.ownerNoticeKey(undefined), '');
  assert.strictEqual(N.ownerNoticeKey('u_1'), '', 'not an /api/me answer');
});

test('clear by agent (and kind), and by turn', () => {
  let l = N.ownerNoticeAdd([], { agent: 'hazel', kind: 'reply', turnId: 't1' });
  l = N.ownerNoticeAdd(l, { agent: 'hazel', kind: 'question', turnId: 'q1' });
  l = N.ownerNoticeAdd(l, { agent: 'birch', kind: 'reply', turnId: 't2' });
  assert.deepStrictEqual(N.ownerNoticeClear(l, 'hazel', 'question').map((x) => x.turnId), ['t1', 't2']);
  assert.deepStrictEqual(N.ownerNoticeClear(l, 'hazel').map((x) => x.turnId), ['t2']);
  assert.deepStrictEqual(N.ownerNoticeClearTurn(l, 'q1').map((x) => x.turnId), ['t1', 't2']);
  assert.deepStrictEqual(N.ownerNoticeClearTurn(l, ''), l, 'an empty turn id clears nothing');
});

test('the words: one, several replies, several questions, a mix', () => {
  assert.deepStrictEqual(N.ownerNoticeText([]), { text: '', single: null });
  const r = (agent, label) => ({ agent, label, kind: 'reply', turnId: '', at: 1 });
  const q = (agent, label) => ({ agent, label, kind: 'question', turnId: '', at: 1 });
  assert.strictEqual(N.ownerNoticeText([r('hazel', 'Hazel')]).text, 'Hazel has a reply for you');
  assert.strictEqual(N.ownerNoticeText([r('hazel', 'Hazel')]).single.agent, 'hazel');
  assert.strictEqual(N.ownerNoticeText([q('birch', 'Birch')]).text, 'Birch needs your answer');
  assert.strictEqual(N.ownerNoticeText([r('a', 'A'), r('b', 'B'), r('c', 'C')]).text, '3 replies for you');
  assert.strictEqual(N.ownerNoticeText([q('a', 'A'), q('b', 'B')]).text, '2 questions need your answer');
  assert.strictEqual(N.ownerNoticeText([r('a', 'A'), q('b', 'B')]).text, '2 for you (1 needs your answer)');
  assert.strictEqual(N.ownerNoticeText([r('a', 'A'), q('b', 'B'), q('c', 'C')]).text, '3 for you (2 need your answer)');
  assert.strictEqual(N.ownerNoticeText([r('a', 'A'), r('b', 'B')]).single, null);
});

test('stored text: bad text gives nothing; entries are cleaned and deduplicated', () => {
  assert.deepStrictEqual(N.ownerNoticeParse('not json'), []);
  assert.deepStrictEqual(N.ownerNoticeParse('{"a":1}'), []);
  const l = N.ownerNoticeParse(JSON.stringify([{ agent: 'hazel', kind: 'reply', at: 1 }, { agent: 'hazel', kind: 'reply', at: 2 }, { nope: 1 }, { agent: 'birch', kind: 'weird', at: 3 }]));
  assert.deepStrictEqual(l.map((x) => [x.agent, x.kind, x.at]), [['hazel', 'reply', 2], ['birch', 'reply', 3]]);
});
