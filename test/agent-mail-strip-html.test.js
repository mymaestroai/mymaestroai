'use strict';
// stripHtml: the same result as the old chain of RegExp replaces for every input, but in linear time on a hostile mail.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripHtml } = require('../lib/agent-mail/gmail');

/** The version this replaced, verbatim: the reference for every result below. */
function old(html) {
  return String(html || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const HANDWRITTEN = [
  '', ' ', '\n', 'hello', 'plain text with no markup at all',
  '<p>Hi there</p>', '<p>One</p>\n<p>Two</p>', '  spaced  \n',
  '<div>block<br />next line</div>', '<br><br><br>blanks', '<br/><br/>mixed',
  '<style>a</style>', '<style>a</style>b', 'a<style>b', 'a<style>b</style>c',
  '<script>x</script>', '<SCRIPT>Y</SCRIPT>', '<script>z</script>w',
  '<scripty>x</script>', '<style>a</script>b</style>',
  '<style>x</style><style>y</style>', '<script>a</script><script>b</script>',
  '<script>a</style><script>b</script>', '<style>a</script>b</style>c</style>d</script>e',
  '<script>unclosed', '<style type="text/css">p{}</style>', '<STYLE TYPE="text/css">p{}</STYLE>',
  '<style  >a</style  >', '<script  src="x"></script  >',
  '<>', '<>>', '<<b>>', '<<', '><', 'a<>b', '< b >', '</p></div></h1>',
  '<h1>Title</h1><h2>Sub</h2><h7>not</h7><li>x</li><tr><td>y</td></tr>',
  'a<b>c</b>d', 'text after the last > and <b>left', '<b>only before', '<b>before and after>text',
  '&nbsp;&lt;&gt;&quot;&#39;&amp;', '&amp;lt;', '&lt;&amp;gt;', 'a & b', '&#39;', '&nbsp;',
  'İ<script>x</script>', 'İ<style>y</style>', 'İ', 'İ</script>', '</SCriPt>x</SCRIPT>',
  'trailing text>', '>leading', '<!-- comment -->', '<!-- unclosed',
  'line  \nline\t\nthird', 'a\n\n\n\nb', 'a\n \nb', ' \n', '\t\n',
  '<br   >', '<br\t/>', '<BR>', '<Br />', '<br  ', '<br/', '<br',
  null, undefined, 0, false, {}, [],
];

/** A small seeded generator (mulberry32), so the random inputs are the same on every run. */
function makeRandom(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ['<', '>', '/', 'script', 'style', '<script>', '</script>', '<STYLE a="b">', '</style>',
  '<br', '<br />', ' ', '\t', '\n', '</p>', 'a', '&lt;', 'İ'];

test('stripHtml gives the same result as the old version on 35 hand-written inputs', () => {
  for (const input of HANDWRITTEN) {
    assert.equal(stripHtml(input), old(input), `hand-written: ${JSON.stringify(input)}`);
  }
});

test('stripHtml gives the same result as the old version on 3000 random strings', () => {
  const next = makeRandom(0x5eed);
  let checked = 0;
  for (let i = 0; i < 3000; i++) {
    const pieces = 1 + Math.floor(next() * 60);            // up to 60 pieces
    let input = '';
    for (let j = 0; j < pieces; j++) input += PIECES[Math.floor(next() * PIECES.length)];
    assert.equal(stripHtml(input), old(input), `random #${i}: ${JSON.stringify(input)}`);
    checked++;
  }
  assert.equal(checked, 3000);
});

const HOSTILE = {
  "'<' x 1e6": '<'.repeat(1e6),
  "'<script>' x 200000": '<script>'.repeat(2e5),
  "'<style>' x 1e5 + '<script>' x 1e5": '<style>'.repeat(1e5) + '<script>'.repeat(1e5),
  "'<script>x</style>' x 1e5": '<script>x</style>'.repeat(1e5),
  "'<br' + ' ' x 1e6": '<br' + ' '.repeat(1e6),
  "'<br  ' x 200000": '<br  '.repeat(2e5),
  "' ' x 1e6 + 'x'": ' '.repeat(1e6) + 'x',
  "'</script>' x 200000": '</script>'.repeat(2e5),
  "'<script' x 200000": '<script'.repeat(2e5),
};

test('stripHtml finishes every hostile input in under 1000 ms', () => {
  for (const [name, input] of Object.entries(HOSTILE)) {
    const started = process.hrtime.bigint();
    const out = stripHtml(input);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(typeof out, 'string');
    assert.ok(ms < 1000, `${name} took ${ms.toFixed(1)} ms`);
  }
});