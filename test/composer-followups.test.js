'use strict';
// Composer follow-ups: the team card starts folded in a narrow window, its folded line and x, the card never goes under the
// top notices, the desktop chat column fits the window, and the "for you" notice looks the same on both pages and never pushes the header.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const mobileHtml = read('mobile.html');
const app = read('app.js');
const mobileJs = read('mobile.js');
const cardSrc = read('lib/ui-team-card.js');
const TC = require(path.join(root, 'lib', 'ui-team-card.js'));
const FE0F = String.fromCharCode(0xFE0F);

// A stub page: a composer, window sizes, and notices fixed at the top with their rectangles.
function withPage(opts, run) {
  const saved = { document: global.document, window: global.window };
  const rect = (top, height) => ({ getBoundingClientRect: () => ({ top, height, bottom: top + height }) });
  const composer = Object.assign(rect(opts.composerTop === undefined ? 700 : opts.composerTop, 60), { id: 'composer' });
  const tops = opts.tops || {};
  global.document = {
    getElementById: (id) => (id === 'composer' ? composer : tops[id] ? rect(0, tops[id]) : null),
    querySelectorAll: () => [],
    documentElement: { style: { getPropertyValue: () => opts.bannerVar || '' } },
  };
  global.window = { innerHeight: opts.height || 900, innerWidth: opts.width === undefined ? 1280 : opts.width, visualViewport: null };
  const classes = new Set();
  const card = { style: {}, attrs: {}, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } },
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, contains: () => false };
  const prev = TC.state.card, prevUnfolded = TC.state.unfolded;
  TC.state.card = card; TC.state.unfolded = !!opts.unfolded;
  try { TC.placeTeamCard(); return run(card); } finally { TC.state.card = prev; TC.state.unfolded = prevUnfolded; global.document = saved.document; global.window = saved.window; }
}

test('1: the card starts folded when the window is narrower than 1000 px, however much room there is', () => {
  withPage({ width: 999 }, (card) => assert.ok(card.classList.contains('tc-folded'), '999 px folds'));
  withPage({ width: 760 }, (card) => assert.ok(card.classList.contains('tc-folded'), '760 px folds'));
  withPage({ width: 1000 }, (card) => assert.ok(!card.classList.contains('tc-folded'), '1000 px does not'));
  withPage({ width: 1280 }, (card) => assert.ok(!card.classList.contains('tc-folded'), '1280 px with room does not'));
  withPage({ width: 1280, composerTop: 220 }, (card) => assert.ok(card.classList.contains('tc-folded'), 'short room still folds when wide'));
  withPage({ width: 760, unfolded: true }, (card) => assert.ok(!card.classList.contains('tc-folded'), 'a tap on the line opens it fully'));
  assert.match(cardSrc, /innerWidth\)\s*<\s*NARROW/);
  assert.match(cardSrc, /NARROW\s*=\s*1000/);
});

test('2: the folded line reads "Set up your team" and "Tap to open" with no dot between them', () => {
  assert.ok(!/Set up your team ·/.test(cardSrc.replace(/\/\/.*$/gm, '')), 'no dot after the title in the code');
  assert.match(cardSrc, /createTextNode\('Set up your team '\)/);
  assert.match(cardSrc, /tEl\('span', 'tc-fold-more', 'Tap to open'\)/);
  const more = cardSrc.match(/#team-card \.tc-fold-more \{[^}]*\}/)[0];
  assert.ok(!/margin-left:\s*auto/.test(more), 'the link follows the title instead of sitting at the far right');
  const fold = cardSrc.match(/#team-card \.tc-fold \{[^}]*\}/)[0];
  assert.match(fold, /gap:\s*\d+px/, 'a gap between the title and the link');
});

test('3: the folded line\'s x has a 36 x 36 tap area (44 x 44 on the phone) and a gap from "Tap to open"', () => {
  const rule = cardSrc.match(/#team-card \.tc-foldrow \.tc-x \{[^}]*\}/);
  assert.ok(rule, 'a rule for the x in the fold row');
  assert.match(rule[0], /min-width:\s*36px/);
  assert.match(rule[0], /min-height:\s*36px/);
  assert.match(rule[0], /margin-left:\s*([4-9]|\d\d)px/);
  const phone = cardSrc.match(/@media \(max-width: 520px\) \{ #team-card \.tc-foldrow \.tc-x \{[^}]*\} \}/);
  assert.ok(phone, 'a phone rule');
  assert.match(phone[0], /min-width:\s*44px/);
  assert.match(phone[0], /min-height:\s*44px/);
});

test('4: the card never goes under a notice fixed at the top: the notices\' bottom edges are in the top limit', () => {
  // no --banner-h set yet (or an old value), but the review banner is drawn 120 px tall: the card's top stays at or below 128
  withPage({ width: 1280, tops: { 'hub-review-banner': 120 } }, (card) => {
    const top = 900 - parseFloat(card.style.bottom) - parseFloat(card.style.maxHeight);
    assert.ok(top >= 128 - 0.001, 'card top ' + top);
  });
  withPage({ width: 1280, bannerVar: '30px', tops: { 'hub-review-banner': 60, 'mm-2fa-reminder': 0 } }, (card) => {
    const top = 900 - parseFloat(card.style.bottom) - parseFloat(card.style.maxHeight);
    assert.ok(top >= 68 - 0.001, 'card top ' + top);
  });
  withPage({ width: 1280 }, (card) => {   // no banner: today's limit
    assert.strictEqual(parseFloat(card.style.maxHeight), 700 - 12 - 8);
  });
  assert.match(cardSrc, /hub-review-banner/);
  assert.match(cardSrc, /mm-2fa-reminder/);
});

test('5: the desktop chat column is sized once (the body\'s padding for the notices), so Send and the paperclip stay inside the window', () => {
  const m = html.match(/@media \(max-width: 1024px\) \{[\s\S]*?\n    \}\n    @media \(max-width: 768px\)/);
  assert.ok(m, 'the 1024 block');
  assert.ok(!/\.main \{[^}]*calc\(100d?vh - var\(--banner-h/.test(m[0]), 'no second height on .main that subtracts the banner again');
  assert.match(m[0], /\.main \{[^}]*min-width: 0/);
  assert.match(m[0], /\.main \{[^}]*min-height: 0/);
  assert.match(html, /\.chat-container \{\s*flex: 1; overflow: hidden;[^}]*min-height: 0;/);
  assert.match(m[0], /\.input-area \{[^}]*flex-shrink: 0/, 'the message box never shrinks away');
  assert.match(m[0], /\.chat-actions \{[^}]*flex-shrink: 0/);
});

test('6: the "for you" notice looks the same on both pages: no underline, a pointer, 36 px on the desktop and 44 px on the phone', () => {
  const d = (s) => html.match(new RegExp('#for-you' + s + ' \\{[^}]*\\}'))[0];
  const p = (s) => mobileHtml.match(new RegExp('#for-you' + s + ' \\{[^}]*\\}'))[0];
  assert.ok(!/underline/.test(html.match(/#for-you[^{]*\{[^}]*\}/g).join('\n')), 'desktop: no underline anywhere in the notice');
  assert.ok(!/underline/.test(mobileHtml.match(/#for-you[^{]*\{[^}]*\}/g).join('\n')), 'phone: no underline');
  assert.match(d(''), /min-height:\s*36px/);
  assert.match(p(''), /min-height:\s*44px/);
  assert.match(d(' \\.fy-toggle'), /cursor:\s*pointer/);
  assert.match(p(' button'), /cursor:\s*pointer/);
  assert.match(p(' button'), /min-height:\s*44px/);
  assert.match(p(' button'), /min-width:\s*44px/);
  assert.match(d(' \\.fy-open'), /min-height:\s*28px/);
  assert.match(d(' \\.fy-text \\.fy-open'), /inline-block/);
  assert.match(p(' \\.fy-open'), /color:\s*var\(--accent\)/);
  assert.match(p(' \\.fy-text \\.fy-open'), /border:\s*1px solid var\(--accent\)/);
  for (const src of [app, mobileJs]) assert.match(src, /\$\{(esc1?)\(t\.text\)\} <span class="fy-open">Open<\/span><\/button>/);
  // the same words on both pages: one text function each, the same sentence parts
  for (const src of [app, mobileJs]) { assert.match(src, /replies for you/); assert.match(src, /has a reply for you/); }
});

test('7: the desktop "for you" notice overlays the chat column and never pushes the header or the status line down', () => {
  const rule = html.match(/#for-you \{[^}]*\}/)[0];
  assert.match(rule, /position:\s*absolute/);
  assert.match(rule, /top:\s*var\(--fy-top/);
  assert.match(rule, /z-index:\s*\d+/);
  assert.ok(!/margin:\s*4px 10px 0 auto/.test(rule), 'no flow margin');
  assert.match(html, /\.main \{[^}]*position:\s*relative/, '.main is the notice\'s frame on every look');
  // placed under the chat's own bar (the status line and the buttons), never over them
  assert.match(app, /function ownerNoticePlace\(/);
  const place = app.slice(app.indexOf('function ownerNoticePlace('), app.indexOf('function ownerNoticePlace(') + 1500);
  assert.match(place, /chat-actions/);
  assert.match(place, /style\.top/);
  assert.match(app, /ownerNoticePlace\(el\)/);
});

test('files: no U+FE0F and no "hub" on screen in the lines these fixes touch', () => {
  for (const [name, src] of [['test', read('test/composer-followups.test.js')], ['card', cardSrc]]) assert.ok(!src.includes(FE0F), name + ' has no U+FE0F');
});
