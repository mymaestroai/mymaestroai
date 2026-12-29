'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { normalizeText, findFigure, textHash } = require('../lib/figure-evidence.js');

const NBSP = '\u00A0';
const EN = '\u2013';

test('markdown page: bold, table pipes and a link inside the sentence', () => {
  const page = '## Rates\n\n| Year | Limit |\n|---|---|\n| 2026 | The **limit is $24,500** for 2026, see [here](https://x.y). |\n';
  const r = findFigure({ text: page, value: 24500, quote: 'the limit is $24,500 for 2026' });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.includes('24,500'));
  // normalized excerpt cut at spaces
  assert.ok(r.excerpt.length <= 300);
});

test('curly quotes, nbsp and en dash on the page match a plain-ASCII quote', () => {
  const page = `He said ${'\u201C'}the limit is\u00A0$24,500${EN} up from last year${'\u201D'} now.`;
  const r = findFigure({ text: page, value: 24500, quote: 'the limit is $24,500- up' });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.includes('24,500'));
});

test('numeric boundaries', () => {
  const no = (t) => assert.equal(findFigure({ text: t, value: 24500 }).ok, false, t);
  no('the figure is 124,500 total');
  no('the figure is 24,500.75 total');
  no('the figure is A24500 total');
  no('the figure is 24,5001 total');
  const yes = (t) => {
    const r = findFigure({ text: t, value: 24500 });
    assert.equal(r.ok, true, t);
    assert.ok(r.excerpt.includes('24,500') || r.excerpt.includes('24500'));
  };
  yes('the figure is 24,500.00 total');
  yes('the figure is 24500 total');
  yes('the limit is $24,500.');
  assert.equal(findFigure({ text: 'x is 124,500 y', value: 24500 }).ok, false);
});

test('percent, percent value, and no float comparison', () => {
  const rate = 'the rate is 7.65% of pay';
  let r = findFigure({ text: rate, value: 7.65, quote: rate, unit: 'percent' });
  assert.equal(r.ok, true);
  r = findFigure({ text: rate, value: '7.65%', quote: rate });
  assert.equal(r.ok, true);
  r = findFigure({ text: rate, value: 0.3, quote: rate });
  assert.equal(r.why, 'value-not-in-quote');
  r = findFigure({ text: 'the share is 0.3 exactly', value: 0.3, quote: 'share is 0.3 exactly' });
  assert.equal(r.ok, true);
  r = findFigure({ text: 'the share is 0.31 exactly', value: 0.3, quote: 'share is 0.31 exactly' });
  assert.equal(r.ok, false, '0.3 must not match 0.31');
  r = findFigure({ text: 'the share is 0.300 exactly', value: 0.3, quote: 'share is 0.300 exactly' });
  assert.equal(r.ok, true, 'trailing decimal zeros stripped');
});

test('quote refused when it is only part of a longer number', () => {
  const r = findFigure({ text: 'they pay 24,500 per year', value: 24500, quote: '500 per year' });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'quote-not-on-page');
});

test('quote failure reasons', () => {
  let r = findFigure({ text: 'the limit is $24,500 for 2026', value: 777, quote: 'the limit is $24,500' });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'value-not-in-quote');
  r = findFigure({ text: 'the limit is $24,500 for 2026', value: 24500, quote: 'the cap is $30,000 here' });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'quote-not-on-page');
  r = findFigure({ text: 'abcdefg', value: 24500, quote: 'short' });
  assert.equal(r.why, 'quote-length');
  r = findFigure({ text: 'x', value: 24500, quote: 'a'.repeat(400) });
  assert.equal(r.why, 'quote-length');
});

test('without a quote: quote-needed, one hit ok, many hits, none', () => {
  let r = findFigure({ text: 'nothing here about 5', value: 5 });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'quote-needed');
  r = findFigure({ text: 'the cap is 24500 dollars', value: 24500 });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.includes('24500'));
  r = findFigure({ text: 'a 24500 b 24500 c 24500', value: 24500 });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'value-many');
  assert.equal(r.count, 3);
  assert.equal(r.near.length, 3);
  r = findFigure({ text: 'nothing about taxes', value: 24500 });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'value-not-on-page');
});

test('negative values', () => {
  let r = findFigure({ text: 'a change of -5 percent', value: -5, quote: 'a change of -5 percent', unit: 'percent' });
  assert.equal(r.ok, true);
  r = findFigure({ text: 'a change of -5 percent', value: -5, quote: 'a change of 5 percent' });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'quote-not-on-page');
});

test('text value on word edges', () => {
  let r = findFigure({ text: 'the term is 24 months long', value: '24 months' });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.includes('24 months'));
  r = findFigure({ text: 'the term is 124 months long', value: '24 months' });
  assert.equal(r.ok, false, 'not inside a longer token');
  assert.equal(r.why, 'value-not-on-page');
  r = findFigure({ text: 'the term is (24 months) long', value: '24 months' });
  assert.equal(r.ok, true, 'punctuation is not a word');
});

test('performance: 4 MB page and a long digit/comma run', () => {
  const long = 'word '.repeat(400000) + 'the limit is $24,500 for 2026'; // ~2.2M chars
  let page = long;
  while (page.length < 4000000) page += ' filler text here';
  let t0 = Date.now();
  let r = findFigure({ text: page, value: 24500 });
  let dt = Date.now() - t0;
  assert.equal(r.ok, true);
  assert.ok(dt < 2000, '4 MB page too slow: ' + dt + ' ms');

  const run = '1,2'.repeat(500000) + '500'; // digits and commas in a row, 1.5M chars
  t0 = Date.now();
  r = findFigure({ text: run, value: 24500 });
  dt = Date.now() - t0;
  assert.ok(r.ok === true || r.ok === false);
  assert.ok(dt < 2000, 'digit run too slow: ' + dt + ' ms');
});

test('excerpt rules', () => {
  const page = 'intro sentence. the limit is $24,500 for 2026 and it applies to everyone filing a return this year. more words follow here to pad the sentence out.';
  let r = findFigure({ text: page, value: 24500 });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.length <= 300);
  assert.ok(r.excerpt.includes('24,500'));
  // a very long page with no spaces at all: the figure is delimited only
  // by punctuation; the excerpt is still cut at <= 300 chars
  const nospace = 'x'.repeat(5000) + '$24,500' + 'y'.repeat(5000);
  r = findFigure({ text: nospace, value: 24500, quote: 'the limit is $24,500' });
  // the quote is not on that page: quote-not-on-page
  assert.equal(r.ok, false);
  assert.equal(r.why, 'quote-not-on-page');
  // without a quote, a space-free page of letters glues the figure to the
  // surrounding letters, so it is not a token; use a page where the figure
  // stands on punctuation alone
  const nospace2 = 'x'.repeat(5000) + '$24,500.' + 'y'.repeat(5000);
  r = findFigure({ text: nospace2, value: 24500 });
  assert.equal(r.ok, true);
  assert.ok(r.excerpt.length <= 300);
  assert.ok(r.excerpt.includes('24,500'));
});

test('textHash', () => {
  const h = textHash('hello world');
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(h, textHash('hello world!'));
  assert.equal(h, textHash('hello world'));
});

test('normalizeText basics', () => {
  assert.equal(normalizeText('  **a**  b ` c | d # e \\ f _ g  '), 'a b c d e f _ g');
  assert.equal(normalizeText('see [text](https://x.y) and ![img](z.png)'), 'see text and');
  assert.equal(normalizeText('\u2018q\u2019'), "'q'");
  assert.equal(normalizeText('a\u200Bb\u00ADc'), 'abc');
});
// ---- one hit and one near miss per rule ----
const hit = (text, value, extra = {}) => assert.equal(findFigure({ text, value, ...extra }).ok, true, `${text} / ${value}`);
const miss = (why, text, value, extra = {}) => assert.equal(findFigure({ text, value, ...extra }).why, why, `${text} / ${value}`);
const onPage = (text, value, unit) => hit(text, value, { quote: text, unit });
const notInQuote = (text, value, unit) => miss('value-not-in-quote', text, value, { quote: text, unit });

test('normalize: empty input, superscripts and subscripts, fractions, NFKC', () => {
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(undefined), '');
  assert.equal(normalizeText(0), '0');
  assert.equal(normalizeText('24,500\u00B9 a\u00B2 b\u2075 c\u2082'), '24,500^1 a^2 b^5 c_2');
  assert.equal(normalizeText('5\u00BD \u2153 \uFF15\uFF10'), '5\u00BD \u2153 50');
  hit('the cap is 24,500\u00B9 for all', 24500);
  miss('value-not-on-page', 'the cap is 24,5001 for all', 24500);
  hit('the cap is 24,500\u2460 for all', 24500);
  notInQuote('wait 5\u2460 years now', 51);
});

test('normalize: markdown quote marks at line starts go, a > elsewhere stays', () => {
  const page = '> The elective deferral limit is\n> > $24,500 for 2026.';
  hit(page, 24500, { quote: 'deferral limit is $24,500 for 2026' });
  assert.equal(normalizeText(page), 'The elective deferral limit is $24,500 for 2026.');
  assert.equal(normalizeText('eGFR > 30'), 'eGFR > 30');
});

test('normalize: zero width, quotes, dashes', () => {
  assert.equal(normalizeText('2\u200B4\u00AD5\uFEFF0\u20600'), '24500');
  assert.equal(normalizeText('\u201Ca\u201D \u2018b\u2019'), '"a" \'b\'');
  assert.equal(normalizeText('\u2010\u2012\u2013\u2014\u2015\u2212\uFE63\uFF0D'), '--------');
  miss('value-not-on-page', 'change \u2212500 here', 500);
  hit('change \u2212500 here', -500);
});

test('normalize: markdown links, images, marks', () => {
  assert.equal(normalizeText('[![i](a.png)](u) x'), 'x');
  assert.equal(normalizeText('24![i](a.png)500'), '24 500', 'a dropped image joins nothing');
  assert.equal(normalizeText('**$24,500**.'), '$24,500.');
  assert.equal(normalizeText('24*500'), '24 500');
  assert.equal(normalizeText('a``\\b'), 'a b');
  assert.equal(normalizeText('10^6|7#8'), '10^6 7 8');
  hit('the cap is **24500**.', 24500);
  miss('value-not-on-page', 'the sum 24*500 here', 24500);
});

test('word characters beyond ASCII', () => {
  miss('value-not-on-page', 'code \u00E924500 here', 24500);
  miss('value-not-on-page', 'code \u{1D400}24500 here', 24500);
  hit('code \u2022 24500 here', 24500);
});

test('tokens: separators and fractions', () => {
  miss('value-not-on-page', 'list 1,2,500 here', 500);
  miss('value-not-on-page', 'version 3.500 here', 500);
  miss('value-not-on-page', 'count 24,50 here', '2450');
  hit('list 1, 2, 500 here', 500);
  onPage('take .5 mg daily', '.5 mg daily');
  notInQuote('take .5 mg daily', 5);
  onPage('take 5 mg daily', 5);
  onPage('wait 5 years now', 5);
  notInQuote('wait 5\u00BD years now', 5);
  notInQuote('wait 5 \u00BD years now', 5);
});

test('tokens: units and other letters', () => {
  for (const unit of ['mg', 'MCG', 'ug', '\u00B5g', 'g', 'kg', 'mL', 'L', 'dL', 'mmol', 'mEq', 'IU', 'mm', 'cm', 'hours', 'days']) hit(`dose 500${unit} daily`, 500);
  hit('rate 500% up', 500, { unit: 'percent' });
  for (const tail of ['th', 'k', 'm', 'mgs', 'mgx', 'M']) miss('value-not-on-page', `dose 500${tail} daily`, 500);
});

test('signs and ranges', () => {
  miss('value-not-on-page', ' -500 ', 500);
  hit(' -500 ', -500);
  miss('value-not-on-page', ' 500 ', -500);
  hit('loss of -$500 now', -500);
  hit('loss of -$500 now', '-$500');
  miss('value-not-on-page', 'loss of -$500 now', 500);
  onPage('years 2020-2024 only', 2024);
  miss('value-not-on-page', 'years 2020-2024 only', -2024);
  onPage('pay $500-1,000 now', 1000);
  onPage('ages 65-74 only', 74);
  notInQuote('ages 65 -74 only', 74);
});

test('scale words', () => {
  miss('value-not-on-page', 'a $150 million fund', 150, { unit: 'USD' });
  notInQuote('a $1.5 million fund', 1.5, 'USD');
  notInQuote('a $1.5-Billion fund', 1.5, 'million USD');
  onPage('a $1.5 million fund', 1.5, 'million USD');
  onPage('a $1.5 million fund', 1.5, 'USD millions');
  // attached letters that are no dose unit: not a number at all, whatever the unit says
  notInQuote('a $1.5million fund', 1.5, 'million USD');
  onPage('a $1.5 millionaire', 1.5, 'USD');
  notInQuote('a $1.5 million fund', '$1.5', 'USD');
  onPage('a budget of 2.5 trillion', '2.5 trillion');
  miss('value-not-on-page', 'a budget of 2.5 trillion', 'budget of 2.5');
});

test('numeric values: forms and exact comparison', () => {
  hit('the cap is $24,500 now', '$24,500');
  hit('the cap is 024500.000 now', 24500);
  miss('value-not-on-page', 'the cap is 9007199254740993 now', '9007199254740992');
  hit('the cap is 9007199254740993 now', '9007199254740993');
  onPage('tiny 0.0000001 amount', 1e-7);
  hit('big 1000000000000000000000 sum', 1e21);
  miss('value-not-on-page', 'the list 1,2,3 here', 123);
  miss('value-not-on-page', 'the cap is Infinity now', Infinity);
  miss('value-not-on-page', 'anything', '');
  miss('value-not-on-page', 'anything', null, { quote: 'anything here' });
});

test('text values: case, edges, short ones, quotes', () => {
  hit('Status: Fully Phased Out now', 'fully phased out');
  miss('value-not-on-page', 'Status: fully phased outer', 'fully phased out');
  miss('quote-needed', 'class is B now', 'class is'.slice(0, 7));
  hit('class is B now', 'class is');
  onPage('the class is C-IV here', 'C-IV');
  miss('value-not-in-quote', 'the class is C-IV here. Other text.', 'C-IV', { quote: 'Other text.' });
});

test('quote: length limits, edges, case, places', () => {
  miss('quote-length', 'abcdefg 500', 500, { quote: 'bcdefg ' });
  hit('abcd 500', 500, { quote: 'abcd 500' });
  const long = 'a'.repeat(296) + ' 500';
  hit(long, 500, { quote: long });
  miss('quote-length', 'a' + long, 500, { quote: 'a' + long });
  hit('The Limit is 500 here', 500, { quote: 'the limit IS 500' });
  miss('quote-not-on-page', '$24,500 for 2026', 24500, { quote: '4,500 for 2026' });
  miss('quote-not-on-page', 'the limit is 24,500', 24, { quote: 'the limit is 24' });
  hit('the limit is 24, then', 24, { quote: 'the limit is 24' });
  miss('value-not-in-quote', 'the limit is 24,500 now', 500, { quote: 'the limit is 24,500' });
  const twice = 'in 2025 the limit is set. in 2026 the limit is set at 500.';
  hit(twice, 500, { quote: 'the limit is set at 500' });
  const second = findFigure({ text: 'see the limit table. ' + 'x '.repeat(80) + 'see the limit table 700 end', value: 700, quote: 'the limit table 700' });
  assert.ok(second.ok && second.excerpt.includes('700 end'));
});

test('near places and counts', () => {
  let r = findFigure({ text: 'cap 500 and 500', value: 500, quote: 'something else' });
  assert.deepEqual([r.why, r.near.length, r.count], ['quote-not-on-page', 2, 0]);
  r = findFigure({ text: 'other words. cap 500', value: 500, quote: 'other words' });
  assert.deepEqual([r.why, r.near.length], ['value-not-in-quote', 1]);
  r = findFigure({ text: 'cap 50 now', value: 50, quote: 'something else' });
  assert.deepEqual(r.near, []);
  r = findFigure({ text: 'the short one', value: 'short', quote: 'something else' });
  assert.deepEqual(r.near, []);
  r = findFigure({ text: '500 500 500 500 500', value: 500 });
  assert.deepEqual([r.why, r.count, r.near.length], ['value-many', 5, 3]);
  miss('quote-needed', 'cap 99.999 now', 99.999);
  miss('quote-needed', 'cap -99 now', -99);
  hit('cap 100 now', 100);
});

test('excerpt keeps the words around the quote', () => {
  const r = findFigure({ text: 'Employees: the deferral limit is **$24,500**.\nCatch-up is extra.', value: 24500, quote: 'the deferral limit is $24,500' });
  assert.equal(r.excerpt, 'Employees: the deferral limit is $24,500. Catch-up is extra.');
});

test('excerpt: 60 a side, whole words, 300 in all', () => {
  const side = 'abcdefg '.repeat(30);
  let r = findFigure({ text: `${side}500 ${side}`, value: 500, quote: 'abcdefg 500 abcdefg' });
  assert.equal(r.why, undefined);
  const words = r.excerpt.split(' ');
  assert.ok(words.every((w) => w === 'abcdefg' || w === '500'), r.excerpt);
  assert.ok(r.excerpt.length > 100 && r.excerpt.length <= 140);
  // a long quote: the room left is shared and the quote stays whole
  const quote = 'start ' + 'mid '.repeat(65) + '500 end';
  r = findFigure({ text: `${side}${quote} ${side}`, value: 500, quote });
  assert.ok(r.excerpt.length <= 300 && r.excerpt.includes(quote));
  assert.ok(r.excerpt.startsWith('abcdefg start') && r.excerpt.endsWith('end abcdefg'), r.excerpt);
  // no space in the context: it is dropped, not cut
  r = findFigure({ text: 'x'.repeat(80) + '.500000,' + 'y'.repeat(80), value: 'x'.repeat(80) });
  assert.ok(r.excerpt.startsWith('x'.repeat(80)));
  r = findFigure({ text: 'x'.repeat(80) + ' (24500) ' + 'y'.repeat(80), value: 24500 });
  assert.equal(r.excerpt, '(24500)');
  // a text value over 300 is cut to its first 300
  const value = 'word '.repeat(80).trim();
  r = findFigure({ text: `before ${value} after`, value });
  assert.equal(r.excerpt, value.slice(0, 300));
});

// A hostile page must cost time in proportion to its size. A fixed limit in milliseconds measured the computer instead (a slow
// shared one failed it), so this compares 4 MB with 1 MB: in proportion is about 4 times, a runaway search 16 times or more.
// A pair that looks bad is measured again, because another program can slow one run; the ceiling catches what is slow at 1 MB too.
const GROWTH_MAX = 9, FLOOR_MS = 25, CEILING_MS = 20000;
function growthProblem(run, name) {
  const time = (size) => { const args = run(size); const t0 = performance.now(); (args.find || findFigure)(args); return performance.now() - t0; };
  let small = Infinity, large = Infinity, problem = '';
  for (let i = 0; i < 3; i++) {
    small = Math.min(small, time(1000000));
    large = Math.min(large, time(4000000));
    problem = large >= CEILING_MS ? `${name}: ${Math.round(large)} ms for 4 MB`
      : large > GROWTH_MAX * Math.max(small, FLOOR_MS) ? `${name}: ${Math.round(small)} ms for 1 MB, ${Math.round(large)} ms for 4 MB` : '';
    if (!problem || large >= CEILING_MS) break;
  }
  return problem;
}
const fillTo = (s, size) => s.repeat(Math.ceil(size / s.length));

test('performance: hostile 4 MB pages', () => {
  const phrase = 'the limit is $24,500 ';
  const cases = [
    ['digits and commas', '1,234', { value: 24500 }],
    ['digits', '1', { value: 24500 }],
    ['brackets', '[', { value: 24500 }],
    ['link ends', '](', { value: 24500 }],
    ['images', '![](', { value: 24500 }],
    ['stars', '*', { value: 24500 }],
    ['many numbers', '500 ', { value: 500 }],
    ['phrase', phrase, { value: 24500 }],
    ['phrase quoted', phrase, { value: 24500, quote: phrase.repeat(10) }],
    ['phrase, value missing', phrase, { value: 999, quote: phrase.repeat(10) }],
    ['self-overlapping quote', 'a', { value: 500, quote: 'a'.repeat(300) }],
    ['self-overlapping words', 'a ', { value: 500, quote: 'a '.repeat(150) }],
  ];
  for (const [name, unit, args] of cases) assert.equal(growthProblem((size) => ({ text: fillTo(unit, size), ...args }), name), '');
});

test('performance: the check itself catches a search that runs away', () => {
  // the work grows with the square of the size: 60 ms or so for 1 MB, 16 times that for 4 MB
  const find = ({ text }) => { const steps = (text.length / 1000000) ** 2 * 60; const end = performance.now() + steps; while (performance.now() < end) { /* busy */ } };
  assert.match(growthProblem((size) => ({ text: fillTo('x', size), find }), 'square'), /^square: \d+ ms for 1 MB, \d+ ms for 4 MB$/);
});

// ---- review fixes ----
test('review: fractions, percent symbol and powers', () => {
  const dose = 'The dose is 1/2 tablet.';
  notInQuote(dose, 1);
  notInQuote(dose, 2);
  onPage('The dose is 1 tablet.', 1);
  notInQuote('The plan covers 500 visits.', '500%');
  onPage('The plan covers 500% more.', '500%');
  notInQuote('The limit is 10\u00B3 units.', 10);
  notInQuote('The limit is 10^3 units.', 10);
  onPage('The limit is 10 units.', 10);
  for (const page of ['24,500\u00B9 for all', '24,500^1 for all']) {
    const r = findFigure({ text: page, value: 24500, quote: page });
    assert.ok(r.ok && r.excerpt.includes('24,500^1'), page);
    hit(page, 24500);
  }
  hit('the cap is 24,500\u00B9 for all', 24500, { quote: 'the cap is 24,500' });
});

test('fractions and ratios: a digit beyond the sign', () => {
  for (const t of ['1/2', '1 / 2', '1\u20442', '1\u22152', '5:30', '1:10', '130/80', '1/1/2026']) {
    for (const n of t.match(/\d+/g)) notInQuote(`value is ${t} here`, Number(n));
  }
  onPage('a $24,500/year cap', 24500);
  onPage('rate 30 mL/min here', 30);
  onPage('50 mg/1000 mg tablet', 1000);
  onPage('Total: 500 now', 500);
  onPage('see 500: see below', 500);
  onPage('pressure 130/80 here', '130/80');
});

test('percent and dollar signs', () => {
  for (const tail of ['%', ' %', ' percent', ' Per Cent']) {
    const page = `the rate is 7.65${tail} of pay`;
    onPage(page, '7.65%');
    notInQuote(page, 7.65, 'USD');
    notInQuote(page, 7.65);
    for (const unit of ['percent', 'per cent', 'PCT', '%', 'Percentage']) onPage(page, 7.65, unit);
  }
  notInQuote('the rate is 7.65 percentile', '7.65%');
  onPage('the rate is 7.65 percentile', 7.65);
  notInQuote('the fee is 500 dollars', '$500');
  onPage('the fee is $500 flat', '$500');
  onPage('the fee is -$500 flat', '-$500');
  notInQuote('the fee is $ 500 flat', '$500');
  notInQuote('a $150^1 million fund', 150, 'USD');
  onPage('a $150^1 million fund', 150, 'million USD');
});

test('superscripts and subscripts', () => {
  assert.equal(normalizeText('10\u00B3 10\u207B\u00B3 H\u2082O 5\u1D57\u02B0 10\u207F x\u2460y'), '10^3 10^-3 H_2O 5th 10n x y');
  for (const t of ['10^3', '10\u00B3', '5^2', '10^-3', '10\u207B\u00B3', 'x_3', 'x\u2083', 'x^+3', 'x_-3']) {
    for (const n of normalizeText(t).match(/\d+/g)) notInQuote(`value ${t} here`, Number(n));
  }
});

test('no quote: a number joined by a hyphen needs one', () => {
  for (const page of ['call 800-829-1040 now', 'pay 829-900 now', 'pay $500-$829 now', 'pay 829-$900 now']) {
    const r = findFigure({ text: page, value: 829 });
    assert.deepEqual([r.why, r.count, r.near.length], ['quote-needed', 1, 1], page);
    onPage(page, 829);
  }
  hit('call 829 - 1040 now', 829);
  hit('the Form-829 is due', 829);
});

test('performance: hostile review pages', () => {
  for (const unit of ['1/', '1 ', '^', '1-', '1^', '\u00B9', '1:', '500%', '500 percent ']) {
    for (const value of [1, 500]) {
      assert.equal(growthProblem((size) => ({ text: fillTo(unit, size), value, quote: value === 1 ? '1 1 1 1 1 1' : undefined }), `${JSON.stringify(unit)} ${value}`), '');
    }
  }
});

test('mixed numbers, times ten, ** powers and more scale and percent words', () => {
  for (const t of ['1 1/2', '1-1/2', '1 and 1/2', '1-\u00BD']) notInQuote(`take ${t} tablets`, 1);
  onPage('take 1 and 2 tablets', 1);
  notInQuote('about 1.5 \u00D7 10\u2076 units', 1.5);
  notInQuote('about 1.5 x 10^6 units', 1.5);
  onPage('about 1.5 x 10 units', 1.5);
  notInQuote('about 10**3 units', 10);
  for (const w of ['thousands', 'hundred', 'bn', 'mn']) notInQuote(`a cap of 500 ${w} here`, 500);
  onPage('a cap of 500 thousands here', 500, 'thousand');
  onPage('a cap of 500 minutes here', 500);
  for (const w of ['per centum', 'pct', 'percentage points']) notInQuote(`a 5 ${w} rise`, 5, 'USD');
  onPage('a 5 per centum rise', '5%');
});

test('a longer mixed number is not its whole part', () => {
  for (const t of ['2 11/16', '2-11/16', '2 and 11/16', '2 11 / 16']) notInQuote(`The dose is ${t} tablets.`, 2);
  hit('Take 2 of 16 tablets.', 2, { quote: 'Take 2 of 16 tablets.' });
});

test('a mark after a number: a footnote only when it is written as an amount, else a power', () => {
  for (const t of ['100\u00B2', '100^2', '994^1', '1,000\u00B2', '1,000^3', '$50^1', '10^3']) {
    const value = Number(t.replace(/[$,]/g, '').split(/[\^\u00B2]/)[0]);
    notInQuote(`The square is ${t} units.`, value);
  }
  for (const t of ['$24,500\u00B2', '$24,500^2', '24,500^1', '24,500^12', '24,500^23', '$994^3']) {
    const value = Number(t.replace(/[$,]/g, '').split(/[\^\u00B2]/)[0]);
    hit(`The limit is ${t} for all.`, value, { quote: `The limit is ${t} for all.` });
  }
});

test('scientific notation gives neither its first number nor its exponent', () => {
  for (const [t, values] of [['3.5E-6', [6, 3.5, -6]], ['3.5e+6', [6, 3.5]], ['3.5E6', [6, 3.5]], ['2e-500', [500, 2]]]) {
    for (const value of values) notInQuote(`The concentration is ${t} mol/L.`, value);
  }
  hit('Take vitamin E - 500 mg a day.', 500, { quote: 'Take vitamin E - 500 mg a day.' });
});
