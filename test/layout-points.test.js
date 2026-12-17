'use strict';
// Four page-layout points: the phone "for you" notice lies over the page (nothing moves); the folded team card sits flush on the
// phone's message box; the open team card leaves room at the end of the message list; the Long-chat selects show their longest option.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const mobileHtml = read('mobile.html');
const mobileJs = read('mobile.js');
const TC = require(path.join(root, 'lib', 'ui-team-card.js'));

// ── 1. the phone notice is an overlay ──
test('phone: #for-you lies over the chat only (fy-over), and stays in the flow on the list screens', () => {
  const base = mobileHtml.match(/    #for-you \{[^}]*\}/)[0];
  assert.match(base, /flex: none/, 'in the flow by default (the list screens keep their fixed controls uncovered)');
  assert.ok(!/position: fixed/.test(base));
  const rule = mobileHtml.match(/#for-you\.fy-over \{[^}]*\}/)[0];
  assert.match(rule, /position: fixed/);
  const z = Number((rule.match(/z-index: (\d+)/) || [])[1]);
  assert.ok(z > 0 && z < 20, 'under the menu (20) and the sheets');
  assert.match(rule, /top: calc\(var\(--sat\) \+ 52px\)/, 'a default top: just under the usual header');
  assert.match(rule, /max-height: calc\(var\(--vvh, 100dvh\) - 124px\)/, 'never reaches the message box, keyboard up or down');
  assert.match(rule, /padding: 0 calc\(12px \+ var\(--sar, 0px\)\) 0 calc\(12px \+ var\(--sal, 0px\)\)/, 'clear of a landscape notch');
  assert.match(mobileHtml, /@media \(min-width: 700px\) \{[\s\S]*?html\.mm-simple #for-you\.fy-over \{ left: calc\(260px \+ var\(--sal, 0px\)\); \}/, 'beside the Simple sidebar');
});

test('phone: forYouPlace sets fy-over only on the chat screen or in Simple', () => {
  const src = mobileJs.match(/function forYouPlace\(bar\) \{[\s\S]*?\n\}\n/)[0];
  const run = (simple, screen, opts = {}) => {
    const cls = new Set(); const style = { top: '', maxHeight: '' };
    const bar = { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) }, style, parentNode: null, remove() {} };
    const at = { parentNode: {}, nextElementSibling: bar, after() {}, closest: (sel) => (sel === '#screen-chat' && screen === 'chat' ? {} : null), getBoundingClientRect: () => ({ bottom: 96.4 }) };
    const scroll = { getBoundingClientRect: () => ({ top: 141.6, height: 500 }) };
    const document = { getElementById: (id) => (id === 'simple-top' && simple ? at : id === 'chat-scroll' && opts.scroll ? scroll : null), querySelector: () => (simple ? null : at) };
    const simpleOn = () => simple;
    new Function('document', 'simpleOn', src + '\nforYouPlace(arguments[2]);')(document, simpleOn, bar);
    return { over: cls.has('fy-over'), top: style.top, maxHeight: style.maxHeight };
  };
  assert.deepStrictEqual(run(false, 'chat'), { over: true, top: '96px', maxHeight: 'calc(var(--vvh, 100dvh) - 168px)' });
  assert.deepStrictEqual(run(false, 'agents'), { over: false, top: '', maxHeight: '' });
  assert.deepStrictEqual(run(false, 'activity'), { over: false, top: '', maxHeight: '' });
  assert.deepStrictEqual(run(true, 'none'), { over: true, top: '96px', maxHeight: 'calc(var(--vvh, 100dvh) - 168px)' });
  // the chat's scroll area starts below the model row: the notice starts there, never on the model picker
  assert.deepStrictEqual(run(false, 'chat', { scroll: true }), { over: true, top: '142px', maxHeight: 'calc(var(--vvh, 100dvh) - 214px)' });
});

test('phone: forYouPlace measures the header bottom so the notice never covers the back arrow and the name', () => {
  const m = mobileJs.match(/function forYouPlace\(bar\) \{[\s\S]*?\n\}\n/)[0];
  assert.match(m, /getBoundingClientRect\(\)/);
  assert.match(m, /bar\.style\.top = /);
  assert.match(mobileJs, /addEventListener\('resize', \(\) => \{ const bar = document\.getElementById\('for-you'\); if \(bar\) forYouPlace\(bar\); \}\)/);
});

// ── 2 and 3. the team card ──
function withPage(composerId, composerTop, opts, run) {
  const saved = { document: global.document, window: global.window, gcs: global.getComputedStyle };
  global.getComputedStyle = () => ({ overflowY: 'auto', rowGap: opts.rowGap || '0px' });
  const comp = { id: composerId, getBoundingClientRect: () => ({ top: composerTop, height: 60, bottom: composerTop + 60 }) };
  const props = {}; const rootClasses = new Set();
  const list = { nodeType: 1, parentNode: null, scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, getBoundingClientRect: () => ({ width: 996, height: 600, right: 1280 }),
    children: (opts.itemRights || []).map((r) => ({ getBoundingClientRect: () => ({ width: 640, height: 80, right: r }) })) };
  global.document = {
    getElementById: (id) => (id === composerId ? comp : null),
    querySelectorAll: (sel) => (sel === '.input-area' ? (composerId === 'composer' ? [] : [comp]) : /messages/.test(sel) ? [list] : []),
    documentElement: {
      style: { getPropertyValue: (k) => props[k] || '', setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } },
      classList: { add: (c) => rootClasses.add(c), remove: (c) => rootClasses.delete(c), contains: (c) => rootClasses.has(c) },
    },
  };
  global.window = { innerHeight: 900, innerWidth: opts.width || 390, visualViewport: null };
  const classes = new Set();
  const card = { style: {}, attrs: {}, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } },
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, contains: () => false,
    getBoundingClientRect: () => ({ height: opts.cardHeight || 300, width: 380, top: 0, bottom: opts.cardHeight || 300 }) };
  const prev = TC.state.card, prevUn = TC.state.unfolded;
  TC.state.card = card; TC.state.unfolded = !!opts.unfolded;
  try { TC.placeTeamCard(); return run({ card, props, rootClasses, list }); } finally { TC.state.card = prev; TC.state.unfolded = prevUn; global.document = saved.document; global.window = saved.window; global.getComputedStyle = saved.gcs; }
}

test('phone: the folded line sits flush on the message box (0-2 px gap), wherever the box is (keyboard up or down)', () => {
  for (const top of [820, 440, 300]) {   // keyboard down, up, a short window
    withPage('composer', top, {}, ({ card }) => {
      assert.ok(card.classList.contains('tc-folded'), 'a 390 px window folds');
      const gap = 900 - top - parseFloat(card.style.bottom);   // the card's bottom edge is this far above the composer top
      assert.ok(Math.abs(gap) <= 2, `gap ${gap} at composer top ${top}`);
    });
  }
});

test('desktop: the card keeps its 12 px gap above the message box (unchanged)', () => {
  withPage('input-1', 700, { width: 1280 }, ({ card }) => { assert.strictEqual(parseFloat(card.style.bottom), 900 - 700 + 12); });
  withPage('input-1', 700, { width: 800 }, ({ card }) => { assert.ok(card.classList.contains('tc-folded')); assert.strictEqual(parseFloat(card.style.bottom), 900 - 700 + 12, 'a folded desktop card too'); });
});

test('the phone placement of the OPEN card keeps its 12 px gap', () => {
  withPage('composer', 800, { width: 390, unfolded: true }, ({ card }) => { assert.ok(!card.classList.contains('tc-folded')); assert.strictEqual(parseFloat(card.style.bottom), 900 - 800 + 12); });
});

test('cardPlacement: gap 0 puts the bottom edge on the composer top; the default stays 12', () => {
  assert.strictEqual(TC.cardPlacement({ composerTop: 700, viewportHeight: 900, topLimit: 40, gap: 0 }).bottom, 200);
  assert.strictEqual(TC.cardPlacement({ composerTop: 700, viewportHeight: 900, topLimit: 40 }).bottom, 212);
});

test('desktop Simple: the open card reserves its height (plus the gap) at the end of the message list, and gives it back on fold and close', () => {
  withPage('input-1', 700, { width: 1280, cardHeight: 340 }, ({ card, props, rootClasses, list }) => {
    assert.ok(!card.classList.contains('tc-folded'));
    assert.strictEqual(props['--tc-pad'], '352px', 'card height 340 + 12');
    assert.ok(rootClasses.has('tc-open'));
    assert.strictEqual(list.scrollTop, list.scrollHeight, 'a list scrolled to its end stays at its end');
  });
  // folded (a narrow window): no padding
  withPage('input-1', 700, { width: 800 }, ({ props, rootClasses }) => { assert.strictEqual(props['--tc-pad'], undefined); assert.ok(!rootClasses.has('tc-open')); });
  // closing removes it
  withPage('input-1', 700, { width: 1280 }, ({ props, rootClasses }) => {
    assert.ok(rootClasses.has('tc-open'));
    TC.state.unfolded = false;
    const dom = global.document.documentElement;
    TC.close();   // state.card is the stub: close() also pads back to 0
    assert.strictEqual(props['--tc-pad'], undefined);
    assert.ok(!dom.classList.contains('tc-open'));
  });
});

test('the card CSS holds the spacer rule for both pages\' message lists', () => {
  const src = read('lib/ui-team-card.js');
  assert.match(src, /html\.tc-open \.messages::after, html\.tc-open #messages::after \{[^}]*height: var\(--tc-pad, 0px\)/);
});

// ── 4. the Long-chat selects show their longest option ──
test('agent card: a select control is at least as wide as its longest option (no ellipsis)', () => {
  assert.match(html, /\.ac-ctl:has\(> \.ac-select\) \{[^}]*max-width: 100%;[^}]*width: max-content;/);
  assert.ok(!/min\(max-content/.test(html), 'no max-content inside min(): invalid CSS, the browser would drop the rule')
  assert.ok(!/\.ac-select[^{]*\{[^}]*text-overflow: ellipsis/.test(html));
  assert.match(mobileHtml, /\.ac-select, \.ac-input \{ width: 100%;/, 'the phone select already spans its row');
});

test('settings: a select row\'s column grows to the longest option but is capped, and is one column on a narrow window', () => {
  assert.match(html, /\.st-row\.st-xrow:has\(\.st-xr > select\) \{ grid-template-columns: minmax\(0, 1fr\) minmax\(340px, max-content\); \}/);
  assert.match(html, /@media \(max-width: 720px\) \{[\s\S]*?\.st-row\.st-xrow:has\(\.st-xr > select\) \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(html, /html\.mm-settings-only \.st-row\.st-xrow:has\(\.st-xr > select\) \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(html, /\.st-row\.st-xrow \{ display: grid; grid-template-columns: minmax\(0, 1fr\) 340px;/, 'the fixed track for every other row is kept');
});

test('desktop Simple: the open card narrows to the room right of the chat column, never under 300 px or over 380', () => {
  withPage('input-1', 700, { width: 1280, itemRights: [900, 924, 610] }, ({ card }) => {
    assert.strictEqual(card.style.width, '328px', '1280 - 16 - 924 - 12: beside the widest item, not over it');
  });
  withPage('input-1', 700, { width: 1600, itemRights: [924] }, ({ card }) => { assert.strictEqual(card.style.width, '380px', 'never wider than usual'); });
  withPage('input-1', 700, { width: 1280, itemRights: [1250] }, ({ card }) => { assert.strictEqual(card.style.width, '', 'too little room: the usual width (the end spacer applies)'); });
  withPage('input-1', 700, { width: 1280, itemRights: [924], unfolded: false }, ({ card }) => { assert.ok(!card.classList.contains('tc-folded')); });
  withPage('composer', 800, { width: 390, itemRights: [380] }, ({ card }) => { assert.ok(!card.style.width, 'the phone keeps its full-width card'); });
});

test('phone: the folded line keeps a spacer of its own height at the end of the chat (the last lines scroll clear of it)', () => {
  withPage('composer', 440, { width: 390, cardHeight: 46 }, ({ card, props }) => {
    assert.ok(card.classList.contains('tc-folded'));
    assert.strictEqual(props['--tc-pad'], '46px');
  });
});

test('the long-chat choice reads Notes only (the help line explains it), so it fits on the phone', () => {
  const g = read('lib/ui-settings-groups.js');
  assert.match(g, /\['dry', 'Notes only'\]/);
  assert.ok(!/Notes only \(writes the brief/.test(g));
});

test('the end spacer takes off the message list\'s own gap (the folded phone line in Simple, the open card)', () => {
  withPage('composer', 440, { width: 390, cardHeight: 46, rowGap: '28px' }, ({ card, props }) => {
    assert.ok(card.classList.contains('tc-folded'));
    assert.strictEqual(props['--tc-pad'], '18px', '46 - the 28 px Simple gap');
  });
  withPage('input-1', 700, { width: 1280, cardHeight: 340, rowGap: '8px' }, ({ props }) => {
    assert.strictEqual(props['--tc-pad'], '344px', '340 + 12 - 8');
  });
});

test('phone: the notice follows the header, the model row and the chat area when they change size without a window resize', () => {
  const place = mobileJs.match(/function forYouPlace\(bar\) \{[\s\S]*?\n\}\n/)[0];
  const watch = mobileJs.match(/function forYouWatchSizes\(\) \{[\s\S]*?\n\}\n/)[0];
  let scrollTop = 141.6;
  const els = {
    'chat-head': { id: 'chat-head' }, 'chat-meta': { id: 'chat-meta' },
    'chat-scroll': { id: 'chat-scroll', getBoundingClientRect: () => ({ top: scrollTop, height: 500 }) },
  };
  const cls = new Set();
  const bar = { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) }, style: { top: '', maxHeight: '' }, parentNode: null, remove() {} };
  const at = { parentNode: {}, nextElementSibling: bar, after() {}, closest: (sel) => (sel === '#screen-chat' ? {} : null), getBoundingClientRect: () => ({ bottom: 52 }) };
  els['for-you'] = bar;
  const document = { getElementById: (id) => els[id] || null, querySelector: () => at };
  const observed = []; let fire = null;
  class ResizeObserver { constructor(cb) { fire = cb; } observe(el) { observed.push(el.id); } }
  const run = new Function('document', 'simpleOn', 'ResizeObserver', 'let forYouSizeWatch = null;\n' + watch + place + '\nreturn forYouPlace;')(document, () => false, ResizeObserver);
  run(bar);
  assert.strictEqual(bar.style.top, '142px');
  assert.deepStrictEqual(observed.sort(), ['chat-head', 'chat-meta', 'chat-scroll']);
  run(bar);
  assert.strictEqual(observed.length, 3, 'each element is watched once');
  scrollTop = 170.2;   // the model row wrapped onto two lines: the chat area starts lower
  fire([]);
  assert.strictEqual(bar.style.top, '170px', 'the observer placed the notice again');
});
