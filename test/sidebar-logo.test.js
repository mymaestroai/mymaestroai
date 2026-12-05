'use strict';
// The sidebar title on the desktop (and the Simple sidebar, which shares the same <h1>): the real logo image
// (icons/hub-192.png) next to 'My Maestro AI', not the blue-square emoji. The phone title never had the emoji.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const BLUE_SQUARE = String.fromCodePoint(0x1F7E6);
const IMG = '<img src="icons/hub-192.png" alt="" aria-hidden="true" width="15" height="15" style="vertical-align: -2px">My Maestro AI';

function read(name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

test('desktop and Simple sidebar: the title is the logo image, not the blue-square emoji', () => {
  const html = read('index.html');
  assert.ok(html.includes(`<h1>${IMG}</h1>`), 'the <h1> starts with the logo image and keeps the text');
  assert.ok(!html.includes(`<h1>${BLUE_SQUARE} My Maestro AI</h1>`), 'the emoji title is gone');
  // The Simple sidebar renders the same #sidebar / .sidebar-header <h1> (html.mm-simple only restyles it),
  // so the one h1 above serves both; there is no second title the emoji could sit next to.
  assert.strictEqual(html.split('My Maestro AI</h1>').length, 2, 'exactly one title ends with My Maestro AI');
  assert.ok(!html.slice(0, html.indexOf('My Maestro AI</h1>')).includes(BLUE_SQUARE), 'no blue-square emoji before the title');
  assert.ok(fs.existsSync(path.join(root, 'icons', 'hub-192.png')), 'icons/hub-192.png exists');
});

test('phone: the topbar title stays plain text (it never had the emoji)', () => {
  const html = read('mobile.html');
  assert.ok(html.includes('<h1>My Maestro AI</h1>'), 'the phone title is present');
  assert.ok(!html.includes(`${BLUE_SQUARE} My Maestro AI`), 'no blue-square emoji next to the phone title');
});

test('no emoji next to My Maestro AI anywhere in the changed files or the version-label test', () => {
  for (const name of ['index.html', 'mobile.html', 'test/ui-version-label.test.js']) {
    const src = read(name);
    const i = src.indexOf('My Maestro AI</h1>');
    assert.ok(i > 0, name + ': the title is still there');
    const before = src.slice(Math.max(0, i - 160), i);
    assert.ok(!before.includes(BLUE_SQUARE), name + ': nothing emoji-like just before the title');
    assert.ok(!src.includes(`${BLUE_SQUARE} My Maestro AI`), name + ': the emoji title string is gone');
  }
});
