'use strict';
// The "Set up your team" bar (the folded #team-card of lib/ui-team-card.js) on the phone page (mobile.html): its stacking
// order must put every sheet and full-screen page of that page above the bar, the hint callout above the bar, and the
// toasts and the approval sheet above what they are above today. Read from the CSS/JS source; no page is run.
// The desktop page (index.html) shares the lib file but keeps its own base z-index (900): it is checked untouched.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const cardSrc = read('lib/ui-team-card.js');
const mobileHtml = read('mobile.html');
const indexHtml = read('index.html');

/** The z-index of the first CSS rule whose prelude matches `re` (null when the rule has none). */
function zOf(src, re) {
  const m = src.match(re);
  if (!m) return null;
  const z = m[0].match(/z-index:\s*(-?\d+)/);
  return z ? Number(z[1]) : null;
}

// The bar: the base rule (shared with the desktop) and the phone-only rule inside the max-width: 520px media query.
const BAR_BASE = zOf(cardSrc, /'#team-card \{[^']*'/);
const barMedia = cardSrc.match(/'@media \(max-width: 520px\) \{ #team-card \{[^']*'/);
assert.ok(barMedia, 'the phone-only #team-card media rule exists');
const BAR_PHONE = zOf(barMedia[0], /#team-card \{[^}]*\}/);

// What the bar must stay below, each read from the phone page's own CSS: the full-screen sheets and their backdrops,
// the small panels over the chat, the toast and the hint callout.
const SHEETS = {
  '.rsn-sheet / .tsn-sheet / #voice-sheet (full-screen, mobile.html:614)': zOf(mobileHtml, /\.rsn-sheet \{[^}]*\}/),
  '#approval-sheet (mobile.html:991)': zOf(mobileHtml, /#approval-sheet \{[^}]*\}/),
  '#settings-sheet (mobile.html:1063)': zOf(mobileHtml, /#settings-sheet \{[^}]*\}/),
  '.ac-panel (mobile.html:1461)': zOf(mobileHtml, /\.ac-panel \{[^}]*\}/),
  '.st-help-panel (mobile.html:1521)': zOf(mobileHtml, /\.st-help-panel \{[^}]*\}/),
  '.st-help-scrim (backdrop, mobile.html:1530)': zOf(mobileHtml, /\.st-help-scrim \{[^}]*\}/),
  '#plus-sheet (mobile.html:1128)': zOf(mobileHtml, /#plus-sheet \{[^}]*\}/),
  '#voice-panel (mobile.html:1151)': zOf(mobileHtml, /#voice-panel \{[^}]*\}/),
};

test('the phone bar sits below the base rule the desktop keeps (900)', () => {
  assert.strictEqual(BAR_BASE, 900, 'the shared base rule is untouched: the desktop page keeps its layer');
  assert.ok(BAR_PHONE !== null && BAR_PHONE < BAR_BASE, `the phone-only rule lowers the bar (${BAR_PHONE} < ${BAR_BASE})`);
});

test('the phone bar sits below every sheet and full-screen page of mobile.html', () => {
  for (const [name, z] of Object.entries(SHEETS)) {
    assert.ok(typeof z === 'number', `${name}: its z-index is read from the source`);
    assert.ok(BAR_PHONE < z, `bar (${BAR_PHONE}) < ${name} (${z})`);
  }
  // the hint callout above the bar
  const hint = zOf(mobileHtml, /\.voice-hint \{[^}]*\}/);
  assert.ok(typeof hint === 'number', 'the hint callout has a z-index');
  assert.ok(BAR_PHONE < hint, `bar (${BAR_PHONE}) < .voice-hint (${hint})`);
});

test('the toasts and the approval sheet keep the layers they are above today', () => {
  // unchanged values on the phone page: toast 30, approval sheet 28, hub-update bar 100000
  assert.strictEqual(zOf(mobileHtml, /#toast \{[^}]*\}/), 30);
  assert.strictEqual(zOf(mobileHtml, /#approval-sheet \{[^}]*\}/), 28);
  assert.strictEqual(zOf(mobileHtml, /#hub-update-bar \{[^}]*\}/), 100000);
  // the phone bar is below all of them, and the sheets stay above the toast's own peers as before
  assert.ok(BAR_PHONE < 28 && BAR_PHONE < 30);
  assert.strictEqual(zOf(indexHtml, /#hub-toast \{[^}]*\}/), 100000, 'the desktop toast is untouched');
});

test('the phone bar keeps its place: the media rule changes only z-index', () => {
  const rule = barMedia[0].match(/#team-card \{([^}]*)\}/)[1];
  const decls = rule.split(';').map((d) => d.trim()).filter(Boolean);
  // the same six declarations as before the fix, plus the lowered z-index: left, right, bottom, width, max-height, radius
  const expected = ['left: 0', 'right: 0', 'bottom: 0', 'width: auto', 'max-height: 70vh', 'border-radius: 14px 14px 0 0'];
  for (const d of expected) assert.ok(rule.includes(d), `keeps ${d}`);
  assert.strictEqual(decls.length, 7, `exactly six declarations plus z-index (got ${decls.length})`);
});