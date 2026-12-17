// Simple view: a reply saved as several consecutive assistant pieces (a step-limit continuation, an interruption) reads as one reply:
// only the last piece carries the time line (no overlap), and the quiet "Still working" line is never shown. Source-text checks plus
// a vm run of simpleMarkStill with a tiny fake DOM. The normal view is untouched (every new rule is under html.mm-simple).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

test('index.html: an assistant piece followed by another hides its time line, Copy and Play, under html.mm-simple only', () => {
  const m = html.match(/^\s*(html\.mm-simple \.message\.assistant:has\(\+ \.message\.assistant\) > \.msg-time,[^{]*\.msg-copy,\s*html\.mm-simple \.message\.assistant:has\(\+ \.message\.assistant\) > \.msg-speak) \{ display: none; \}/m);
  assert.ok(m, 'the sibling rule exists');
  assert.ok(m[1].split(',').every(s => s.trim().startsWith('html.mm-simple ')), 'every selector scoped to Simple');
  assert.ok(/html\.mm-simple \.simple-still \{ display: none; \}/.test(html), 'the quiet line is hidden in Simple');
  assert.ok(!/^\s*\.simple-still\b/m.test(html), 'no rule outside Simple touches .simple-still');
  assert.ok(!/(^|\n)\s*\.message\.assistant:has\(\+/.test(html), 'no unscoped sibling rule');
});

test('app.js: decorateMessage tags the quiet line (any view), the CSS alone hides it', () => {
  const d = app.slice(app.indexOf('function decorateMessage('), app.indexOf('function setMessageTime('));
  assert.ok(/simpleMarkStill\(el\);/.test(d));
  assert.ok(!/classList\.contains\('mm-simple'\)/.test(d.slice(d.indexOf('function simpleMarkStill'))), 'tagging is not view-dependent');
});

function load() {
  const src = app.slice(app.indexOf('function simpleMarkStill('), app.indexOf('// The line under a message (msgTimeLabel'));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.f = simpleMarkStill;', ctx);
  return ctx.f;
}
const para = (tag, text, extra = '') => {
  const cls = new Set();
  const em = { tagName: tag };
  const p = { textContent: text, firstElementChild: em, lastElementChild: em, classList: { add: (c) => cls.add(c) }, cls };
  if (extra === 'mixed') p.lastElementChild = { tagName: 'SPAN' };
  return p;
};

test('simpleMarkStill tags only the italic Still-working paragraph', () => {
  const f = load();
  const still = para('EM', 'Still working: picked up again after 200 steps.');
  const still2 = para('I', 'Still working: picked up again after 1,200 steps.');
  const other = para('EM', 'Finished after 15 steps.');
  const mixed = para('EM', 'Still working: picked up again after 200 steps.', 'mixed');
  const plain = { textContent: 'Still working: picked up again after 200 steps.', firstElementChild: null, lastElementChild: null, classList: { add() { throw new Error('plain text must not be tagged'); } } };
  f({ querySelectorAll: () => [still, still2, other, mixed, plain] });
  assert.ok(still.cls.has('simple-still'));
  assert.ok(still2.cls.has('simple-still'));
  assert.ok(!other.cls.has('simple-still'));
  assert.ok(!mixed.cls.has('simple-still'));
});
