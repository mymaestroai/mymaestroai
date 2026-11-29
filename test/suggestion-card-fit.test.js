'use strict';
// The "<Lead> has a suggestion" card (the Set up teams offer) and the Undo lines sit in a slot right above the message box: on the
// phone #team-offer-slot inside #composer, on the computer .team-offer-slot between the messages and .input-area. 2026-11-28 the
// phone showed the card's first button and a half, the rest cut off at the box (the slot's fixed quarter-height cap). Now
// teamOfferSlotCap / teamOfferSlotFit size the slot from the real geometry: the room between the chat's top and the rest of the
// composer, inside the visual viewport (the on-screen keyboard), less a strip of chat; a taller card scrolls inside the slot.
// Functions are cut out of the page sources and run with fake geometry; no hub data is read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const mjs = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mhtml = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function fnFrom(src, name) {
  const a = src.search(new RegExp(`function ${name}\\(`));
  assert.ok(a >= 0, `${name} exists`);
  const open = src.indexOf('{', src.indexOf(')', a));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(a, i + 1);
  }
  throw new Error('unbalanced ' + name);
}
const dedent = (s) => s.split('\n').map((l) => l.trim()).join('\n');
const capOf = (src) => new Function(`${fnFrom(src, 'teamOfferSlotCap')}; return teamOfferSlotCap;`)();
const phoneCap = capOf(mjs);
const deskCap = capOf(app);

// ── the placement function ──
test('teamOfferSlotCap: the same code on both pages', () => {
  assert.strictEqual(dedent(fnFrom(mjs, 'teamOfferSlotCap')), dedent(fnFrom(app, 'teamOfferSlotCap')));
});

test('teamOfferSlotCap: the room between the chat top and the rest of the composer, less a 96 px strip of chat', () => {
  for (const cap of [phoneCap, deskCap]) {
    // the reported phone: 844 px tall, the chat starts at 95, the composer ends at 791 (the tab bar below it), the box row is 52 px tall
    const g = { viewTop: 0, viewH: 844, top: 95, bottom: 791, restH: 52 };
    const c = cap(g);
    assert.strictEqual(c, 791 - 52 - 95 - 96);
    assert.ok(c >= 330, 'the whole card (about 330 px with three buttons) fits: nothing goes under the box');
    // the slot's bottom is the box row's top (it is in the flow above it): with the cap, the chat strip and the row fit the visible height
    assert.ok(g.top + 96 + c + g.restH <= g.viewTop + g.viewH);
  }
});

test('teamOfferSlotCap: a multi-line message box (taller composer) takes room from the card', () => {
  const one = phoneCap({ viewTop: 0, viewH: 844, top: 95, bottom: 791, restH: 52 });
  const three = phoneCap({ viewTop: 0, viewH: 844, top: 95, bottom: 791, restH: 140 });
  assert.strictEqual(one - three, 88);
});

test('teamOfferSlotCap: the on-screen keyboard (visual viewport) bounds the room; a pinch-free iOS scroll moves its top', () => {
  // keyboard up: the visible height is 430; the composer's layout bottom is still 791 (the box is above the keyboard only by --vvh)
  const kb = phoneCap({ viewTop: 0, viewH: 430, top: 95, bottom: 791, restH: 52 });
  assert.strictEqual(kb, 430 - 52 - 95 - 96);
  // iOS scrolled the visual viewport down by 200 px: the visible area is 200..630; the chat top (95) is out of sight
  const sc = phoneCap({ viewTop: 200, viewH: 430, top: 95, bottom: 791, restH: 52 });
  assert.strictEqual(sc, 630 - 52 - 200 - 96);
});

test('teamOfferSlotCap: never below one button (64 px) on a tiny view; bad input gives the minimum, never NaN', () => {
  assert.strictEqual(phoneCap({ viewTop: 0, viewH: 300, top: 95, bottom: 300, restH: 120 }), 64);
  assert.strictEqual(phoneCap({}), 64);
  assert.strictEqual(phoneCap(null), 64);
  assert.strictEqual(phoneCap({ viewTop: 'x', viewH: NaN, top: undefined, bottom: 900, restH: -5 }), 900 - 96);   // viewH unknown: the composer's bottom
});

// ── the phone: teamOfferSlotFit with a fake DOM ──
function rect(top, height) { return { top, bottom: top + height, height }; }
function phoneFit({ hidden = false, slotRect = rect(524, 211), compRect = rect(523, 268), chatTop = 95, vv = { height: 844, offsetTop: 0, scale: 1 }, innerHeight = 844 } = {}) {
  const slot = { hidden, style: { maxHeight: '' }, getBoundingClientRect: () => slotRect };
  const comp = { getBoundingClientRect: () => compRect };
  const scroll = { getBoundingClientRect: () => rect(chatTop, 400) };
  const els = { 'team-offer-slot': slot, composer: comp, 'chat-scroll': scroll };
  const win = { visualViewport: vv, innerHeight };
  const fit = new Function('$', 'window', `${fnFrom(mjs, 'teamOfferSlotCap')}\n${fnFrom(mjs, 'teamOfferSlotFit')}; return teamOfferSlotFit;`)((id) => els[id] || null, win);
  return { fit, slot, win };
}

test('phone teamOfferSlotFit: the reported geometry gets a cap that holds the whole card (it was a quarter, 211 px)', () => {
  // composer 523..791: the slot 524..735 (clipped at 211), the rest (the box row) 735..791
  const h = phoneFit();
  h.fit();
  assert.strictEqual(h.slot.style.maxHeight, `${791 - (791 - 735) - 95 - 96}px`);
  assert.ok(parseInt(h.slot.style.maxHeight, 10) > 330);
});

test('phone teamOfferSlotFit: keyboard up (visualViewport 430 px) gives a smaller cap; the card scrolls inside it', () => {
  const h = phoneFit({ vv: { height: 430, offsetTop: 0, scale: 1 }, compRect: rect(250, 180), slotRect: rect(251, 120) });
  h.fit();
  // the composer's bottom is 430, the rest below the slot is 430 - 371 = 59
  assert.strictEqual(h.slot.style.maxHeight, `${430 - 59 - 95 - 96}px`);
  const rule = mhtml.match(/\.team-offer-slot \{([^}]*)\}/)[1];
  assert.match(rule, /overflow-y: auto/, 'taller content scrolls inside the slot, so every button can be reached');
});

test('phone teamOfferSlotFit: a hidden slot drops the inline cap; a chat screen not showing is left alone; a pinch zoom measures the layout viewport', () => {
  const h = phoneFit({ hidden: true });
  h.slot.style.maxHeight = '200px';
  h.fit();
  assert.strictEqual(h.slot.style.maxHeight, '');
  const off = phoneFit({ compRect: rect(0, 0) });
  off.fit();
  assert.strictEqual(off.slot.style.maxHeight, '', 'nothing measured while the composer has no size');
  const z = phoneFit({ vv: { height: 300, offsetTop: 400, scale: 2 }, innerHeight: 844 });
  z.fit();
  assert.strictEqual(z.slot.style.maxHeight, `${791 - 56 - 95 - 96}px`, 'zoomed: the visual viewport is not the keyboard');
});

test('phone: the fit runs on paint, resize, visualViewport resize and scroll, focus and blur, input, and when the composer or header changes size', () => {
  assert.match(fnFrom(mjs, 'teamSetupSlotPaint'), /teamOfferSlotFit\(\)/, 'after the slot is painted');
  assert.match(fnFrom(mjs, 'composerTightPaint'), /teamOfferSlotFit\(\)/, 'composerTightPaint (focus, blur, window and visualViewport resize)');
  assert.match(mjs, /input\.addEventListener\('input', teamOfferSlotFit\);/, 'the box grows with what is typed');
  assert.match(mjs, /vvPaint\.addEventListener\('scroll', teamOfferSlotFit\);/, 'the visual viewport scrolls (iOS, keyboard up)');
  assert.match(mjs, /new ResizeObserver\(\(\) => teamOfferSlotFit\(\)\)/);
  assert.match(mjs, /if \(el\.id !== 'team-offer-slot'\) fitRO\.observe\(el\)/, 'every part of the composer but the slot itself (its cap is the output)');
  assert.match(mjs, /for \(const id of \['chat-head', 'chat-meta'\]\)/);
  // the input listener that sizes the box is registered before the fit's
  assert.ok(mjs.indexOf("input.addEventListener('input', () => { composerInputFit(input);") < mjs.indexOf("input.addEventListener('input', teamOfferSlotFit);"));
  // the slot is inside #composer, above the box row (its bottom is the row's top)
  assert.match(mhtml, /<div id="composer">\s*<div id="team-offer-slot" class="team-offer-slot" hidden><\/div>/);
});

// ── the computer: the same placement for .team-offer-slot ──
// A laid-out column: it ends at the window's bottom; the input area (100 px) sits right under the slot; the slot holds min(card, cap) and
// stands as low as it can, but never higher than the messages' top plus what the messages keep (keep: room they will not give up). A slot
// taller than that pushes the input area below the window, as in the 1280 x 560 screenshot.
function layout(slot, { msgsTop, keep, vv, content }) {
  const cap = parseInt(slot.style.maxHeight, 10);
  const h = Number.isFinite(cap) ? Math.min(content(), cap) : content();
  const bottom = Math.max(vv.height - 100, msgsTop + keep + h);
  return { slot: rect(bottom - h, h), below: rect(bottom, 100) };
}
function deskFit({ hidden = false, msgsTop = 287, keep = 0, card = 330, vv = { height: 800, offsetTop: 0, scale: 1 } } = {}) {
  let slot = null;
  const at = () => layout(slot, { msgsTop, keep, vv, content: () => card });
  const sibs = [{ hidden: false, offsetHeight: 100, getBoundingClientRect: () => at().below, classList: { contains: () => false }, nextElementSibling: null }];
  const box = { getBoundingClientRect: () => rect(82, vv.height - 82) };
  slot = { hidden, style: { maxHeight: '' }, parentElement: box, nextElementSibling: sibs[0], getBoundingClientRect: () => at().slot };
  const msgs = { getBoundingClientRect: () => rect(msgsTop, 80) };
  const doc = { getElementById: (id) => (id === 'team-offer-slot-c1' ? slot : id === 'messages-c1' ? msgs : null) };
  const fit = new Function('document', 'window', `${fnFrom(app, 'teamOfferSlotCap')}\n${fnFrom(app, 'teamOfferSlotFit')}; return teamOfferSlotFit;`)(doc, { visualViewport: vv, innerHeight: vv.height });
  return { fit, slot };
}

test('desktop teamOfferSlotFit: the column bounds the card; a box the card pushed out of the column still counts', () => {
  const h = deskFit();
  h.fit('c1');
  assert.strictEqual(h.slot.style.maxHeight, `${800 - 100 - 287 - 96}px`);
  // a short window: the card already pushed the input area below the column's bottom (600); its full height is kept below the slot
  const s = deskFit({ vv: { height: 600, offsetTop: 0, scale: 1 } });   // uncapped, the 330 px card ends at 617: the input area is pushed out
  assert.ok(layout(s.slot, { msgsTop: 287, keep: 0, vv: { height: 600 }, content: () => 330 }).below.bottom > 600);
  s.fit('c1');
  assert.strictEqual(s.slot.style.maxHeight, `${Math.max(64, 600 - 100 - 287 - 96)}px`);
  const hid = deskFit({ hidden: true });
  hid.slot.style.maxHeight = '50px';
  hid.fit('c1');
  assert.strictEqual(hid.slot.style.maxHeight, '');
});

// ── the computer, a short window: the card folds to one line when its whole height does not fit (the 1280 x 560 screenshot) ──
function foldFit({ fullH = 330, vvH = 800, keep = 0 } = {}) {
  const classes = new Set();
  const vv = { height: vvH, offsetTop: 0, scale: 1 };
  const slot = {
    id: 'team-offer-slot-c1', hidden: false, style: { maxHeight: '' }, dataset: {}, scrollTop: 40,
    classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }, contains: (c) => classes.has(c) },
    // the whole card's height, measured unfolded; folded the slot holds one line (36 px + its padding)
    get scrollHeight() { return classes.has('team-offer-folded') ? 52 : fullH; },
  };
  const at = () => layout(slot, { msgsTop: 287, keep, vv, content: () => slot.scrollHeight });
  slot.getBoundingClientRect = () => at().slot;
  const first = { focused: 0, focus() { this.focused++; } };
  slot.querySelector = (sel) => (sel === '.team-offer-card' ? {} : sel === '[data-team-offer]' ? first : null);
  slot.nextElementSibling = { hidden: false, offsetHeight: 100, getBoundingClientRect: () => at().below, nextElementSibling: null };
  const box = { getBoundingClientRect: () => rect(82, vv.height - 82) };   // the chat column ends at the window's bottom (resizes follow vv.height)
  slot.parentElement = box;
  const line = { closest: (sel) => (sel === '.team-offer-slot' ? slot : null) };
  const msgs = { getBoundingClientRect: () => rect(287, 80) };
  const doc = { getElementById: (id) => (id === 'team-offer-slot-c1' ? slot : id === 'messages-c1' ? msgs : null) };
  const api = new Function('document', 'window', `${fnFrom(app, 'teamOfferSlotCap')}\n${fnFrom(app, 'teamOfferSlotFit')}\n${fnFrom(app, 'teamOfferOpen')}; return { teamOfferSlotFit, teamOfferOpen };`)(doc, { visualViewport: vv, innerHeight: vvH });
  return { ...api, slot, line, first, vv, folded: () => classes.has('team-offer-folded') };
}

test('desktop fold: too little room for the whole card (1280 x 560) -> one folded line; enough room -> the card in full', () => {
  const short = foldFit({ vvH: 560 });   // room: 560 - 100 - 287 - 96 = 77 px, the card needs 330
  short.teamOfferSlotFit('c1');
  assert.strictEqual(short.folded(), true);
  assert.strictEqual(short.slot.style.maxHeight, '77px');
  const tall = foldFit({ vvH: 900 });   // room: 900 - 100 - 287 - 96 = 417 px >= 330
  tall.teamOfferSlotFit('c1');
  assert.strictEqual(tall.folded(), false);
  assert.strictEqual(tall.slot.style.maxHeight, '417px');
});

test('desktop fold: not pressed, it follows the room both ways (taller window unfolds, shorter folds again)', () => {
  const h = foldFit({ vvH: 560 });
  h.teamOfferSlotFit('c1');
  assert.strictEqual(h.folded(), true);
  h.vv.height = 900; h.teamOfferSlotFit('c1');
  assert.strictEqual(h.folded(), false, 'the room grew: the whole card shows');
  h.vv.height = 560; h.teamOfferSlotFit('c1');
  assert.strictEqual(h.folded(), true, 'the room shrank again and the person had not opened it');
});

test('desktop fold: a press opens it in full, it takes the chat strip too (still above the box), and stays open when the room shrinks', () => {
  const h = foldFit({ vvH: 560 });
  h.teamOfferSlotFit('c1');
  assert.strictEqual(h.folded(), true);
  h.teamOfferOpen(h.line);
  assert.strictEqual(h.folded(), false);
  assert.strictEqual(h.slot.dataset.offerOpen, '1');
  assert.strictEqual(h.slot.style.maxHeight, `${560 - 100 - 287}px`, 'the room down to the box; the rest of the card scrolls inside the slot');
  assert.strictEqual(h.first.focused, 1, 'the first answer gets the focus');
  assert.strictEqual(h.slot.scrollTop, h.slot.scrollHeight, 'the card is shown scrolled to its answers (they sit at its end; the text above scrolls)');
  h.vv.height = 900; h.teamOfferSlotFit('c1');
  h.vv.height = 520; h.teamOfferSlotFit('c1');
  assert.strictEqual(h.folded(), false, 'opened by the person: never folds again by itself');
});

test('desktop fold: opened at 1280 x 560 with a chat that keeps 40 px, the message box stays in the window (it was pushed 40 px below)', () => {
  const h = foldFit({ vvH: 560, keep: 40 });
  h.teamOfferSlotFit('c1');
  h.teamOfferOpen(h.line);
  assert.strictEqual(h.slot.style.maxHeight, `${560 - 100 - 287 - 40}px`, 'the cap gives back what the chat keeps');
  const below = h.slot.nextElementSibling.getBoundingClientRect();
  assert.ok(below.bottom <= 560, `the input area ends inside the window (${below.bottom})`);
  const none = foldFit({ vvH: 560 });   // a chat that gives up its whole strip: the cap is the computed room, nothing taken back
  none.teamOfferSlotFit('c1'); none.teamOfferOpen(none.line);
  assert.strictEqual(none.slot.style.maxHeight, `${560 - 100 - 287}px`);
});

test('phone: the folded line keeps the message box focused when pressed (pointerdown and mousedown), so it opens under the finger', () => {
  const wire = fnFrom(mjs, 'teamSetupWire');
  assert.match(wire, /slot\.addEventListener\('pointerdown', keepFocus\);/);
  assert.match(wire, /slot\.addEventListener\('mousedown', keepFocus\);/);
  assert.match(wire, /if \(t && t\.closest\('\[data-team-offer-expand\]'\)\) e\.preventDefault\(\);/);
});

// changed (Build team polish, 2e): the desktop line says "Click to open" (a mouse); the phone keeps "Tap to open". The line's aria-expanded follows
// the open state (2d), so the desktop pin reads it from teamSetupOfferHtml(open).
test('desktop fold: the folded line carries the phone\'s line with a desktop word; it is a button; CSS swaps line and card; the click is delegated; a new card starts by the room', () => {
  const offer = fnFrom(app, 'teamSetupOfferHtml');
  assert.match(offer, /<button type="button" class="team-offer-fold" data-team-offer-expand aria-expanded="\$\{open \? 'true' : 'false'\}"><b>\$\{lead\} has a suggestion<\/b><span class="team-offer-more">Click to open<\/span><\/button>/, 'desktop: Click to open');
  assert.doesNotMatch(offer, /Tap to open/, 'no touch word on the desktop');
  assert.match(mjs, /<b>\$\{lead\} has a suggestion<\/b><span class="team-offer-more">Tap to open<\/span>/, 'the phone: Tap to open');
  assert.doesNotMatch(fnFrom(mjs, 'teamSetupOfferHtml'), /Click to open/, 'the phone keeps its word');
  assert.match(idx, /\.team-offer-fold \{ display: none; \}/);
  assert.match(idx, /\.team-offer-slot\.team-offer-folded \.team-offer-card \{ display: none; \}/);
  assert.match(idx, /\.team-offer-slot\.team-offer-folded \.team-offer-fold \{ display: flex;/);
  assert.match(app, /const unfold = t\.closest\('\[data-team-offer-expand\]'\);\s*if \(unfold\) \{ e\.preventDefault\(\); teamOfferOpen\(unfold\); return; \}/);
  assert.match(fnFrom(app, 'teamSetupChatPaint'), /if \(!html\.includes\('data-team-offer-expand'\)\) delete slot\.dataset\.offerOpen;/);
});

test('desktop: the slot scrolls inside, does not shrink away, is fitted when painted and watched by a ResizeObserver', () => {
  const rule = idx.match(/\.team-offer-slot \{([^}]*)\}/)[1];
  assert.match(rule, /overflow-y: auto/);
  assert.match(rule, /flex-shrink: 0/);
  assert.match(fnFrom(app, 'teamSetupChatPaint'), /teamOfferSlotWatch\(slot, chat\.id\); teamOfferSlotFit\(chat\.id\);/);
  const watch = fnFrom(app, 'teamOfferSlotWatch');
  assert.match(watch, /new ResizeObserver\(\(\) => teamOfferSlotFit\(chatId\)\)/);
  assert.match(watch, /el !== slot && !el\.classList\.contains\('messages'\)/, 'not the slot nor the messages (their size follows the cap)');
});

// ── Build team polish 2c, 2d ──
test('2c desktop: the three answers sit on ONE row when they fit (wrap, gap 8px, each as wide as its words); the phone is unchanged', () => {
  const row = idx.match(/\.team-offer-card \.question-options \{([^}]*)\}/);
  assert.ok(row, 'a rule for the card\'s answers');
  assert.match(row[1], /flex-direction: row/);
  assert.match(row[1], /flex-wrap: wrap/);
  assert.match(row[1], /gap: 8px/);
  const btn = idx.match(/\.team-offer-card \.question-option \{([^}]*)\}/);
  assert.ok(btn && /flex: 0 1 auto/.test(btn[1]) && /width: auto/.test(btn[1]), 'each answer is as wide as its words');
  assert.ok(!/\.team-offer-card \.opt \{[^}]*flex-wrap/.test(mhtml), 'the phone keeps its stacked answers');
});

const deskOfferHtml = (open) => new Function('hubEsc', 'teamSetupLeadDisplay', `${fnFrom(app, 'teamSetupOfferHtml')}; return teamSetupOfferHtml(${open ? 'true' : ''});`)((s) => String(s), () => 'Hazel');
const foldAttr = (h) => (/data-team-offer-expand aria-expanded="(true|false)"/.exec(h) || [])[1];
test('2d desktop: the fold line\'s aria-expanded is "false" while folded and "true" once the press opened the card (live and on the next paint)', () => {
  assert.strictEqual(foldAttr(deskOfferHtml(false)), 'false');
  assert.strictEqual(foldAttr(deskOfferHtml(true)), 'true');
  // the press: the line it was pressed on says true at once
  const h = foldFit({ vvH: 560 });
  const attrs = { 'aria-expanded': 'false' };
  h.line.setAttribute = (k, v) => { attrs[k] = v; };
  h.slot.dataset.shown = deskOfferHtml(false);
  h.teamOfferSlotFit('c1');
  assert.strictEqual(attrs['aria-expanded'], 'false', 'folded: false');
  h.teamOfferOpen(h.line);
  assert.strictEqual(attrs['aria-expanded'], 'true', 'opened by the press: true');
  assert.strictEqual(h.slot.dataset.shown, deskOfferHtml(true), 'the painted html now matches the open state, so a repaint does not redraw the card');
  // the next paint (teamSetupChatPaint) renders the line from the slot's open state
  const slot = { dataset: {}, innerHTML: '', hidden: false };
  const chat = { id: 'c1', agent: 'hazel' };
  const paint = new Function('document', 'teamSetup', 'isHubAdmin', 'hubEsc', 'teamSetupLeadDisplay', 'teamSetupUndoHtml', 'teamOfferSlotFit', 'teamOfferSlotWatch',
    `${fnFrom(app, 'teamSetupOfferHtml')}\n${fnFrom(app, 'teamSetupChatPaint')}; return teamSetupChatPaint;`)(
    { getElementById: (id) => (id === 'team-offer-slot-c1' ? slot : null) }, { lead: { name: 'hazel' }, offer: 'pending' }, () => true, (s) => String(s), () => 'Hazel', () => '', () => {}, () => {});
  paint(chat);
  assert.strictEqual(foldAttr(slot.innerHTML), 'false', 'a new card: folded line says false');
  slot.dataset.offerOpen = '1';
  paint(chat);
  assert.strictEqual(foldAttr(slot.innerHTML), 'true', 'opened: the repainted line says true');
});

test('2d phone: the folded line says aria-expanded="false"; the card opened from it has a title button with aria-expanded="true" that folds it again', () => {
  const run = (tight, open) => new Function('esc', 'teamSetupLeadDisplay', `let composerTight = ${tight}; let teamOfferOpen = ${open};\n${fnFrom(mjs, 'teamSetupOfferHtml')}; return teamSetupOfferHtml();`)((s) => String(s), () => 'Hazel');
  const folded = run(true, false);
  assert.match(folded, /<button type="button" class="team-offer-expand" data-team-offer-expand aria-expanded="false"><b>Hazel has a suggestion<\/b><span class="team-offer-more">Tap to open<\/span><\/button>/);
  const opened = run(true, true);
  assert.match(opened, /<div class="qh"><button type="button" class="team-offer-head" data-team-offer-expand aria-expanded="true"><b>Hazel has a suggestion<\/b><\/button><\/div>/, 'open: the control says true');
  assert.doesNotMatch(opened, /aria-expanded="false"/);
  assert.match(opened, /data-team-offer="show"/, 'the answers are there');
  const roomy = run(false, false);
  assert.doesNotMatch(roomy, /data-team-offer-expand|aria-expanded/, 'enough room: no fold control at all');
  // the press toggles: the line opens it, the open card's title folds it again
  assert.match(fnFrom(mjs, 'teamSetupWire'), /if \(t\.closest\('\[data-team-offer-expand\]'\)\) \{ e\.preventDefault\(\); teamOfferOpen = !teamOfferOpen; teamSetupSlotPaint\(\); return; \}/);
  assert.match(mhtml, /\.team-offer-head \{[^}]*min-height: 32px;/);
});
