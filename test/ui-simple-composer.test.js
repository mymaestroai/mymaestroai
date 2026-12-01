'use strict';
// Simple's desktop message box: the text on its own full-width row, the controls on a row underneath
// (attach and the reasoning level left; mic, call and Send right). Advanced's rules are untouched.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const css = html.slice(html.indexOf('<style id="simple-mode-css">'), html.indexOf('</style>', html.indexOf('<style id="simple-mode-css">')));

test('the box wraps: the text row is full width and comes first', () => {
  assert.match(css, /html\.mm-simple \.input-area \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /html\.mm-simple \.input-area > \* \{ order: 5; \}/);
  assert.match(css, /html\.mm-simple \.input-wrapper \{[^}]*order: 0; flex: 1 1 100%; width: 100%;/);
});

test('controls row: attach then the reasoning level on the left, the rest pushed right', () => {
  assert.match(css, /html\.mm-simple \.input-area > button\[title\^="Attach"\] \{ order: 1; \}/);
  assert.match(css, /html\.mm-simple \.input-area > \.simple-lvl \{ order: 2; margin-right: auto; \}/);
  assert.match(css, /html\.mm-simple \.input-area:not\(:has\(> \.simple-lvl\.on\)\) > button\[title\^="Attach"\] \{ margin-right: auto; \}/);
});

test('the text grows a few lines, then scrolls', () => {
  assert.match(css, /html\.mm-simple \.input-area textarea \{ width: 100%; min-height: 44px; max-height: 168px; overflow-y: auto;/);
});

test('every new rule is scoped to Simple', () => {
  for (const line of css.split('\n').filter((l) => /input-area|input-wrapper/.test(l) && /\{/.test(l))) {
    assert.ok(line.trim().startsWith('html.mm-simple') || line.trim().startsWith('@media') || line.trim().startsWith('/*'), line.trim().slice(0, 80));
  }
});

// ── the toolbar buttons (the owner: "MESSED UP buttons in the toolbar") ──
const ruleBodies = (sel) => {   // the declarations of every rule whose selector list is exactly sel
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css.replace(/\/\*[\s\S]*?\*\//g, '')))) if (m[1].trim() === sel) out.push(m[2]);
  return out;
};

test('the generic composer button rule resets colours only: it no longer rounds and unpads every button (a button with words is not squeezed)', () => {
  const generic = ruleBodies('html.mm-simple .input-area button');
  assert.strictEqual(generic.length, 1);
  assert.match(generic[0], /background: none;/);
  assert.match(generic[0], /color: var\(--sm-sec\);/);
  assert.match(generic[0], /border: 0;/);
  assert.ok(!/border-radius/.test(generic[0]), 'no border-radius on every composer button');
  assert.ok(!/padding/.test(generic[0]), 'no padding:0 on every composer button');
  // round and unpadded: only the icon buttons
  const icon = ruleBodies('html.mm-simple .input-area > button[title^="Attach"], html.mm-simple .input-area .mic-btn, html.mm-simple .input-area .remove-preview');
  assert.strictEqual(icon.length, 1, 'the icon-button rule');
  assert.match(icon[0], /border-radius: 50%;/);
  assert.match(icon[0], /padding: 0;/);
  // the buttons with words keep their own shape
  assert.match(css, /html\.mm-simple \.input-area \[id\^="send-"\] \{[^}]*border-radius: 20px; padding: 0 18px;/);
  assert.match(css, /html\.mm-simple \.input-area \.simple-lvl > button \{[^}]*padding: 0 10px 0 12px; border-radius: 18px;/);
});

test('the call button centres its icon in the 44px circle; colours unchanged', () => {
  assert.match(css, /html\.mm-simple \.input-area \.mic-btn\.simple-call \{ display: inline-flex; align-items: center; justify-content: center; padding: 0;/);
  assert.match(css, /html\.mm-simple \.input-area \.mic-btn\.simple-call \{ width: 44px; height: 44px; background: var\(--accent-fill\);/);   // changed on purpose (confirm-card polish 2): the shared filled-button colour
  assert.match(css, /html\.mm-simple \.input-area \.mic-btn\.simple-call\.call \{ background: var\(--simple-call-live-bg\);/);
});

test('the per-agent voice chip and its "…" are hidden in Simple only (the rule beats the page\'s [hidden] toggle)', () => {
  assert.match(css, /html\.mm-simple \.input-area \.voice-agent-chip-wrap \{ display: none !important; \}/);
  const outside = html.replace(css, '');
  assert.ok(!/[^-]\.voice-agent-chip-wrap \{ display: none/.test(outside), 'Advanced does not hide it');
});
