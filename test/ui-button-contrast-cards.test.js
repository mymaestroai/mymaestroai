'use strict';
// Button contrast for the two card buttons that were still on the plain accent (white on it is 3.84 to 1): the feature card's
// "Turn on" (.fc-go) and the team card's "Create these agents" (.tc-go) use the shared fill variables, with the shared hover.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const rule = (src, selector) => {
  const at = src.indexOf(selector + ' {');
  assert.ok(at >= 0, 'rule not found: ' + selector);
  return src.slice(src.indexOf('{', at) + 1, src.indexOf('}', at));
};

test('the feature card main button fills with --accent-fill and hovers with --accent-fill-hover', () => {
  const src = read('lib/ui-feature-card.js');
  const base = rule(src, 'button.fc-go');
  assert.match(base, /background: var\(--accent-fill\)/);
  assert.doesNotMatch(base, /var\(--accent\)/);
  assert.match(base, /color: var\(--on-accent\)/);
  assert.match(rule(src, 'button.fc-go:hover'), /background: var\(--accent-fill-hover\)/);
});

test('the team card main button fills with --accent-fill and hovers with --accent-fill-hover', () => {
  const src = read('lib/ui-team-card.js');
  const base = rule(src, 'button.tc-go');
  assert.match(base, /background: var\(--accent-fill\)/);
  assert.doesNotMatch(base, /var\(--accent\)/);
  assert.match(rule(src, 'button.tc-go:hover'), /background: var\(--accent-fill-hover\)/);
});
