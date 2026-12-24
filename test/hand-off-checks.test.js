'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_ITEMS, MAX_ITEM, MAX_TEXT,
  parseItems, readAnswers, summary, instructions, similarOpen, similarWarning,
} = require('/tmp/beacon-dr/lib/hand-off-checks.js');

// ---- parseItems ----

test('parseItems: bullets, numbers, blank lines, folding', () => {
  assert.deepEqual(
    parseItems('- builds\n* tests\n\u2022 docs\n\n1. one\n2) two\n'),
    ['builds', 'tests', 'docs', 'one', 'two']
  );
});

test('parseItems: whitespace folded, indented lines kept', () => {
  assert.deepEqual(parseItems('  -   lots    of   space  \n\t1.\tnumbered\t'), ['lots of space', 'numbered']);
});

test('parseItems: not a string or blank gives []', () => {
  assert.deepEqual(parseItems(''), []);
  assert.deepEqual(parseItems('   \n  \n'), []);
  assert.deepEqual(parseItems(null), []);
  assert.deepEqual(parseItems(undefined), []);
  assert.deepEqual(parseItems(42), []);
  assert.deepEqual(parseItems({ a: 1 }), []);
});

test('parseItems: more than 10 items throws', () => {
  assert.equal(MAX_ITEMS, 10);
  const text = Array.from({ length: 11 }, (_, i) => `- item ${i + 1}`).join('\n');
  assert.throws(() => parseItems(text), /at most 10 done_means conditions, one per line\./);
});

test('parseItems: an item over 300 characters throws', () => {
  assert.equal(MAX_ITEM, 300);
  const long = 'x'.repeat(MAX_ITEM + 1);
  assert.throws(() => parseItems(`- ${long}`), /at most 300 characters\./);
  assert.equal(parseItems(`- ${'x'.repeat(MAX_ITEM)}`).length, 1);
});

test('parseItems: text over 3000 characters throws', () => {
  assert.equal(MAX_TEXT, 3000);
  const many = Array.from({ length: 10 }, () => 'y'.repeat(300));
  const text = many.map((line, i) => `- ${line}`).join('\n');
  assert.ok(text.length > MAX_TEXT);
  assert.throws(() => parseItems(text), /at most 3000 characters\./);
});

// ---- readAnswers ----

test('readAnswers: met, not met, partly met, not checked, unmet', () => {
  const count = 4;
  const answers = readAnswers(count, ['1. met: tests pass', '2. not met: docs missing', '3. partly met: some tests', '4. not checked: out of time']);
  assert.deepEqual(answers.get(1), { met: true });
  assert.deepEqual(answers.get(2), { met: false });
  assert.deepEqual(answers.get(3), { met: false });
  assert.deepEqual(answers.get(4), { met: false });
});

test('readAnswers: unmet is not met', () => {
  assert.deepEqual(readAnswers(1, ['1. unmet: no time']).get(1), { met: false });
});

test('readAnswers: met alone, with marks, and with a dash', () => {
  assert.deepEqual(readAnswers(1, ['1. met']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. *met*: tests']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. met — done']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. met - done']).get(1), { met: true });
});

test('readAnswers: "1. Met the team" is no answer', () => {
  assert.equal(readAnswers(1, ['1. Met the team']).size, 0);
});

test('readAnswers: separators and marks and case', () => {
  assert.deepEqual(readAnswers(1, ['1) Met: ok']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1: not met - ok']).get(1), { met: false });
  assert.equal(readAnswers(1, ['2. NOT MET: ok']).size, 0); // number 2 out of range of count 1
  const one = readAnswers(1, ['**1.** `met`: ok']);
  assert.deepEqual(one.get(1), { met: true });
});

test('readAnswers: last answer wins', () => {
  const answers = readAnswers(2, ['1. not met: first', '1. met: changed my mind', '2. met: fine']);
  assert.deepEqual(answers.get(1), { met: true });
  assert.equal(answers.size, 2);
});

test('readAnswers: numbers outside 1..count ignored', () => {
  const answers = readAnswers(3, ['0. met: nope', '4. met: out of range', '99. not met: out of range', '2. met: fine']);
  assert.equal(answers.size, 1);
  assert.deepEqual(answers.get(2), { met: true });
});

test('readAnswers: lines inside code fences count', () => {
  const answers = readAnswers(1, ['```', '1. met: shown in a fenced report', '```']);
  assert.deepEqual(answers.get(1), { met: true });
});

test('readAnswers: every other word is not met', () => {
  assert.equal(readAnswers(1, ['1. done-ish']).size, 0);
  assert.equal(readAnswers(1, ['1. yes']).size, 0);
});

test('readAnswers: leading spaces and bullets stripped', () => {
  assert.deepEqual(readAnswers(1, ['    - 1. met: indented']).get(1), { met: true });
});

test('readAnswers: a dash mid-sentence is not a met tail (no answer)', () => {
  assert.equal(readAnswers(1, ['1. Met with the supplier \u2014 delivery is late']).size, 0);
  assert.equal(readAnswers(1, ['1. Met with the supplier \u2013 delivery is late']).size, 0);
  assert.equal(readAnswers(1, ['1. Met the team - all agreed']).size, 0);
});

test('readAnswers: a dash right after met is a met tail', () => {
  assert.deepEqual(readAnswers(1, ['1. met \u2014 tests pass']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. met\u2013 tests pass']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. **met** \u2014 tests pass']).get(1), { met: true });
});

test('readAnswers: met alone and wrapped in marks, with trailing spaces, is met', () => {
  assert.deepEqual(readAnswers(1, ['**1. met**']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. met']).get(1), { met: true });
  assert.deepEqual(readAnswers(1, ['1. met  ']).get(1), { met: true });
});

test('summary: supplier dash line over one condition gives met 0 and the no-answer wording', () => {
  const out = summary(['builds clean'], ['1. Met with the supplier \u2014 delivery is late'], 'sam');
  assert.equal(out.met, 0);
  assert.equal(out.total, 1);
  assert.equal(
    out.line,
    'Done means: the report doesn\'t answer the condition, so it doesn\'t count as met. Check it yourself or ask agent "sam".'
  );
});

// ---- summary ----

const items = ['builds clean', 'tests pass', 'docs updated', 'reviewed'];

test('summary: empty items gives null', () => {
  assert.equal(summary([], ['1. met: ok'], 'sam'), null);
  assert.equal(summary(null, ['1. met: ok'], 'sam'), null);
});

test('summary: none answered', () => {
  const out = summary(items, ['nothing here'], 'sam');
  assert.equal(out.total, 4);
  assert.equal(out.met, 0);
  assert.equal(
    out.line,
    'Done means: the report doesn\'t answer any of the 4 conditions, so none counts as met. Check them yourself or ask agent "sam".'
  );
});

test('summary: one condition, none answered', () => {
  const out = summary(['builds clean'], ['nothing'], 'sam');
  assert.equal(
    out.line,
    'Done means: the report doesn\'t answer the condition, so it doesn\'t count as met. Check it yourself or ask agent "sam".'
  );
});

test('summary: all met', () => {
  const out = summary(items, ['1. met: built', '2. met: ran', '3. met: wrote', '4. met: read'], 'sam');
  assert.equal(out.met, 4);
  assert.equal(out.line, 'Done means, by agent "sam"\'s own account: 4 of 4 met.');
});

test('summary: some not met, none unanswered', () => {
  const out = summary(items, ['1. met: built', '2. not met: failing', '3. partly met: partial', '4. met: read'], 'sam');
  assert.equal(out.met, 2);
  assert.equal(
    out.line,
    'Done means, by agent "sam"\'s own account: 2 of 4 met. Not met: 2. tests pass; 3. docs updated. Hand the rest back or tell the person you work for.'
  );
});

test('summary: some unanswered', () => {
  const out = summary(items, ['1. met: built', '2. not met: failing', '4. met: read'], 'sam');
  assert.equal(out.met, 2);
  assert.equal(
    out.line,
    'Done means, by agent "sam"\'s own account: 2 of 4 met. Not met: 2. tests pass. Not answered: 3. docs updated. Unanswered conditions don\'t count as met. Hand the rest back or tell the person you work for.'
  );
});

test('summary: last answer wins, partly met counts as not met', () => {
  const out = summary(items, ['1. met: built', '2. not met: first', '2. partly met: changed', '3. met: read', '4. not checked: no time'], 'sam');
  assert.equal(out.met, 2);
  assert.equal(
    out.line,
    'Done means, by agent "sam"\'s own account: 2 of 4 met. Not met: 2. tests pass; 4. reviewed. Hand the rest back or tell the person you work for.'
  );
});

test('summary: a condition\'s own closing full stop is dropped', () => {
  const dotItems = ['builds clean.', 'tests pass.'];
  const out = summary(dotItems, ['1. met: built', '2. not met: failing'], 'sam');
  assert.equal(
    out.line,
    'Done means, by agent "sam"\'s own account: 1 of 2 met. Not met: 2. tests pass. Hand the rest back or tell the person you work for.'
  );
});

// ---- instructions ----

test('instructions: numbered lines plus the closing check line', () => {
  assert.deepEqual(instructions(['builds clean', 'tests pass']), [
    'Done means:',
    '1. builds clean',
    '2. tests pass',
    'Check your work against each one before you end. End your final report with one line per condition: "1. met: how you checked it" or "1. not met: what is missing". If you did not check one, it is not met.',
  ]);
});

// ---- similarOpen ----

const open = [
  { id: 'ho-1', target: 'sam', topic: 'refactor the parser for batch 1', project: 'pj-1' },
  { id: 'ho-2', target: 'owner', topic: 'write docs', project: 'pj-2' },
];

test('similarOpen: same topic is similar', () => {
  const hit = similarOpen({ topic: 'refactor the parser for batch 1', target: 'sam', project: 'pj-1' }, open);
  assert.deepEqual(hit, { id: 'ho-1', target: 'sam', topic: 'refactor the parser for batch 1' });
});

test('similarOpen: reordered words are similar', () => {
  const hit = similarOpen({ topic: 'batch 1 parser refactor', target: 'nobody' }, open);
  assert.equal(hit.id, 'ho-1');
});

test('similarOpen: different batch numbers never similar', () => {
  assert.equal(similarOpen({ topic: 'refactor the parser for batch 2', target: 'sam', project: 'pj-1' }, open), null);
});

test('similarOpen: the continued id is skipped', () => {
  assert.equal(
    similarOpen({ topic: 'refactor the parser for batch 1', target: 'sam', project: 'pj-1', continues: 'ho-1' }, open),
    null
  );
});

test('similarOpen: one-word topics are not compared', () => {
  const list = [{ id: 'ho-3', target: 'sam', topic: 'parser' }];
  assert.equal(similarOpen({ topic: 'parser fix', target: 'sam' }, list), null); // "parser" alone is one word, not compared
  const same = [{ id: 'ho-4', target: 'owner', topic: 'parser' }];
  assert.equal(similarOpen({ topic: 'parser', target: 'sam' }, same).id, 'ho-4'); // exactly equal, one word each side
});

test('similarOpen: same target and project lowers the bar to 0.4', () => {
  const list = [{ id: 'ho-5', target: 'sam', topic: 'alpha beta gamma delta epsilon zeta', project: 'pj-9' }];
  // 3 of 9 shared: score 0.33, below 0.4, so not similar even with the same target and project.
  assert.equal(similarOpen({ topic: 'alpha beta gamma eta theta iota kappa', target: 'sam', project: 'pj-9' }, list), null);
  // 4 of 9 shared: score 0.44, below 0.6 but >= 0.4 with the same target and project.
  const hit = similarOpen({ topic: 'alpha beta gamma delta eta theta iota kappa', target: 'sam', project: 'pj-9' }, list);
  assert.equal(hit && hit.id, 'ho-5');
  // Without the same project it is not similar.
  assert.equal(similarOpen({ topic: 'alpha beta gamma delta eta theta iota kappa', target: 'sam', project: 'pj-8' }, list), null);
  // Without the same target it is not similar either.
  assert.equal(similarOpen({ topic: 'alpha beta gamma delta eta theta iota kappa', target: 'owner', project: 'pj-9' }, list), null);
});

test('similarOpen: empty or missing input gives null', () => {
  assert.equal(similarOpen({}, []), null);
  assert.equal(similarOpen({ topic: '' }, open), null);
  assert.equal(similarOpen({ topic: 'the and of' }, open), null);
});

// ---- similarWarning ----

test('similarWarning: exact text', () => {
  const text = similarWarning({ id: 'ho-7', target: 'sam', topic: 'fix the login page' });
  assert.equal(
    text,
    'Already open: ho-7 to sam, "fix the login page", looks like the same work. If it is, cancel one with hand_off_cancel, or send what is new with hand_off_note.'
  );
});
// ---- non-ASCII topics ----

test('similarOpen: Cyrillic and accented topics are compared by their words', () => {
  const list = [
    { id: 'ho-c1', target: 'sam', topic: 'обновить парсер конфигурации', project: null },
    { id: 'ho-c2', target: 'sam', topic: 'Réviser le résumé final', project: null },
  ];
  assert.equal(similarOpen({ topic: 'Обновить парсер конфигурации', target: 'agent-b' }, list).id, 'ho-c1');
  assert.equal(similarOpen({ topic: 'réviser résumé final', target: 'agent-b' }, list).id, 'ho-c2');
  assert.equal(similarOpen({ topic: 'другая задача совсем', target: 'agent-b' }, list), null);
});

test('similarOpen: numbers in other scripts count as numbers', () => {
  const list = [{ id: 'ho-n1', target: 'sam', topic: 'партия ١ разбор данных', project: null }];
  assert.equal(similarOpen({ topic: 'партия ٢ разбор данных', target: 'sam' }, list), null);
  assert.equal(similarOpen({ topic: 'партия ١ разбор данных', target: 'sam' }, list).id, 'ho-n1');
});
