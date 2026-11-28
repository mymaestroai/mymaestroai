'use strict';
// The team card never covers the message box; the two-factor bar keeps its space while Settings is open;
// the long-chat select fits its column; the backup hint lines up with the fields.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const mobileHtml = read('mobile.html');
const TC = require(path.join(root, 'lib', 'ui-team-card.js'));
const cardSrc = read('lib/ui-team-card.js');

test('placement: the card sits above the composer and its height is capped to the room', () => {
  assert.strictEqual(typeof TC.placeTeamCard, 'function');
  assert.strictEqual(typeof TC.cardPlacement, 'function');
  const p = TC.cardPlacement({ composerTop: 700, viewportHeight: 900, topLimit: 40 });
  assert.strictEqual(p.bottom, 900 - 700 + 12);
  // the card's top edge (viewport - bottom - height) stays at or below the top limit
  assert.ok(900 - p.bottom - p.maxHeight >= 40 - 0.001);
  assert.strictEqual(p.maxHeight, 700 - 12 - 40);
});

test('placement: a keyboard-short viewport and a tall composer never give a negative height', () => {
  const p = TC.cardPlacement({ composerTop: 120, viewportHeight: 400, topLimit: 100 });
  assert.ok(p.maxHeight >= 0);
  assert.ok(p.bottom >= 12);
  const q = TC.cardPlacement({ composerTop: 5, viewportHeight: 400, topLimit: 100 });
  assert.ok(q.maxHeight >= 0);
});

test('placement: no composer keeps today\'s place', () => {
  assert.strictEqual(TC.cardPlacement({ composerTop: null, viewportHeight: 900, topLimit: 8 }), null);
  assert.strictEqual(TC.cardPlacement({ composerTop: undefined, viewportHeight: 900, topLimit: 8 }), null);
  assert.strictEqual(TC.cardPlacement({ composerTop: NaN, viewportHeight: 900, topLimit: 8 }), null);
});

test('the card is placed from the composer on both pages, re-placed on resize and cleaned up on close', () => {
  assert.match(cardSrc, /#composer/);
  assert.match(cardSrc, /\.input-area/);
  assert.match(cardSrc, /visualViewport/);
  assert.match(cardSrc, /ResizeObserver/);
  assert.match(cardSrc, /addEventListener\('resize'/);
  assert.match(cardSrc, /removeEventListener\('resize'/);
  assert.match(cardSrc, /overflow-y: auto/);
  assert.match(cardSrc, /placeTeamCard\(\)/);
  assert.ok(/id="composer"/.test(mobileHtml), 'mobile.html has #composer');
  assert.ok(/<div class="input-area"/.test(read('app.js')), 'app.js builds .input-area (desktop composer: textarea, Send, paperclip)');
});

test('two-factor bar keeps its space while Settings is open (hidden, not removed)', () => {
  assert.match(html, /html\.mm-settings-open #mm-2fa-reminder\s*\{\s*visibility:\s*hidden;\s*pointer-events:\s*none;?\s*\}/);
  assert.match(html, /html\.mm-settings-only #mm-2fa-reminder\s*\{\s*display:\s*none;?\s*\}/);
  assert.ok(!/mm-settings-open #mm-2fa-reminder[^{]*\{[^}]*display:\s*none/.test(html), 'display:none is no longer used for mm-settings-open');
});

test('the long-chat select shrinks inside its column', () => {
  assert.match(html, /\.st-xrow \.st-xr select\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0/);
  assert.match(html, /\.st-xrow \.st-xr\s*\{[^}]*min-width:\s*0/);
  assert.match(html, /grid-template-columns: minmax\(0, 1fr\) 340px;/);   // the right track stays fixed; the select shrinks inside it
});

test('the backup password hint starts where the fields start', () => {
  assert.match(html, /html:not\(\.mm-settings-only\) \.st-modal:has\(\.st-panes\) \.bk-body > \.st-hint\s*\{\s*margin-left:\s*230px/);
});

// A stub page: composers with rectangles, the card's style, window sizes. placeTeamCard reads the globals.
function withPage(composers, run) {
  const saved = { document: global.document, window: global.window };
  const rect = (top, height) => ({ getBoundingClientRect: () => ({ top, height, bottom: top + height }) });
  const els = composers.map(([id, top, height]) => Object.assign(rect(top, height), { id }));
  global.document = {
    getElementById: (id) => els.find((e) => e.id === id) || null,
    querySelectorAll: (sel) => (sel === '.input-area' ? els.filter((e) => e.id !== 'composer' && e.id !== 'chat-head') : []),
    documentElement: { style: { getPropertyValue: () => '' } },
  };
  global.window = { innerHeight: 900, visualViewport: null };
  const card = { style: {} };
  const prev = TC.state.card;
  TC.state.card = card;
  try { TC.placeTeamCard(); return run(card, els); } finally { TC.state.card = prev; global.document = saved.document; global.window = saved.window; }
}

test('placement: with several drawn composers the card sits above the highest one (none is covered)', () => {
  withPage([['a', 700, 80], ['b', 640, 140], ['c', 0, 0]], (card) => {
    assert.strictEqual(card.style.bottom, (900 - 640 + 12) + 'px');
  });
});

test('placement: too little room above the message box hides the card until there is room again', () => {
  withPage([['composer', 100, 60]], (card) => { assert.strictEqual(card.style.visibility, 'hidden'); });
  withPage([['composer', 700, 60]], (card) => { assert.strictEqual(card.style.visibility, ''); });
});

test('placement: the card is placed again while open (a screen change or a growing box resizes no window), and the timer stops on close', () => {
  const watch = cardSrc.slice(cardSrc.indexOf('function watchPlace'), cardSrc.indexOf('function close'));
  assert.match(watch, /const tick = setInterval\(on, \d+\)/);
  assert.match(watch, /clearInterval\(tick\)/);
});

test('placement: on the phone the card stays below the chat header (back and the agent name stay visible)', () => {
  withPage([['chat-head', 0, 60], ['composer', 800, 60]], (card) => {
    // top edge = innerHeight - bottom - maxHeight; it must not reach above the header's bottom
    const top = 900 - parseFloat(card.style.bottom) - parseFloat(card.style.maxHeight);
    assert.ok(top >= 60, 'card top ' + top);
  });
});
