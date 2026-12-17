'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the top changelog section has unique bold entry titles', () => {
  const section = read('CHANGELOG.md').split(/^## /m)[1];
  assert.notEqual(section, undefined, 'Expected a level-two changelog heading');

  const seen = new Set();
  for (const [, title] of section.matchAll(/^-[ \t]+\*\*(.+?)\*\*/gm)) {
    assert.ok(!seen.has(title), `Duplicate changelog title: ${title}`);
    seen.add(title);
  }
});

test('Git uses the union merge driver for CHANGELOG.md', () => {
  assert.match(read('.gitattributes'), /^CHANGELOG\.md merge=union$/m);
});
