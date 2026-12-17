'use strict';
// Settings follow-ups 3: four section texts take the normal hint indent; the kinds checkboxes get a row gap;
// the two-factor reminder bar steps aside while Settings is open; the two-factor summary is one phrase.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('the four section texts carry no margin-left:0', () => {
  const lines = [
    /<div class="st-hint"[^>]*>Newer versions of the Claude and Codex apps/,
    /<div id="st-cw-list"[^>]*>/,
    /<div class="st-hint"[^>]*>Everything that makes this My Maestro yours/,
    /<div id="st-ready-list"[^>]*>/,
  ];
  for (const re of lines) {
    const m = re.exec(app);
    assert.ok(m, `${re} is found`);
    assert.ok(m[0].includes('st-hint'), `${re} is a section hint`);
    assert.ok(!/margin-left:\s*0/.test(m[0]), `${re} has no margin-left:0`);
  }
});

test('wrapped rows of the Kinds of agent checkboxes have a row gap', () => {
  assert.match(html, /\.sc-kinds \.sc-kind-list \{[^}]*flex-wrap: wrap;[^}]*row-gap: 8px;/);
});

test('the two-factor reminder bar is hidden while Settings is open, and the class follows the dialog', () => {
  // hidden but keeping its box (layoutBanners still counts its height, so the page does not move); the phone frame drops it
  assert.match(html, /html\.mm-settings-open #mm-2fa-reminder\s*\{\s*visibility:\s*hidden;\s*pointer-events:\s*none;?\s*\}/);
  assert.match(html, /html\.mm-settings-only #mm-2fa-reminder\s*\{\s*display:\s*none;?\s*\}/);
  const from = app.indexOf('function syncSettingsOpen(');
  assert.ok(from > 0, 'syncSettingsOpen exists');
  const to = app.indexOf('\n    }\n', from) + 7;
  const classes = new Set();
  let laid = 0, overlay = null;
  const document = {
    documentElement: { classList: { toggle(c, on) { on ? classes.add(c) : classes.delete(c); return on; }, contains: (c) => classes.has(c) } },
    getElementById: (id) => (id === 'st-overlay' ? overlay : null),
  };
  const sync = new Function('document', 'layoutBanners', `${app.slice(from, to)}\nreturn syncSettingsOpen;`)(document, () => { laid++; });
  overlay = {}; sync();
  assert.ok(classes.has('mm-settings-open'), 'set when the dialog is there');
  assert.strictEqual(laid, 1, 'banners laid out again');
  sync(); assert.strictEqual(laid, 1, 'no change, no new layout');
  overlay = null; sync();
  assert.ok(!classes.has('mm-settings-open'), 'cleared when the dialog is gone');
  assert.strictEqual(laid, 2, 'banners laid out again on close');
  // every way of removing the overlay is caught by one observer on the page body, and stModal syncs on open
  assert.match(app, /new MutationObserver\(\(\) => syncSettingsOpen\(\)\)\.observe\(document\.body, \{ childList: true \}\)/);
  assert.match(app, /document\.body\.appendChild\(overlay\);[^\n]*\n\s*syncSettingsOpen\(\);/);
});

test('the safety summary has no separate a2fa-me part', () => {
  assert.match(app, /safety: \['a2fa', 'sb', 'appr'\]/);
  assert.doesNotMatch(app, /a2fa-me/);
});
