'use strict';
// iPhone home-screen (standalone) app: with the keyboard up iOS may ignore scrollTo, resize the layout viewport only partly, or leave the document
// scrolled. composerViewportPin must MEASURE the body's real top (getBoundingClientRect, client coordinates) and move it onto the visible top
// (vv.offsetTop), not assume scrollTo(0, 0) worked and the layout viewport is unresized.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const fnSrc = (src, name) => {
  const i = src.search(new RegExp('function ' + name + '\\('));
  assert.ok(i >= 0, name + ' exists');
  let depth = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (!depth) break; } }
  return src.slice(i, j + 1);
};

// The blind function this fix replaced (kept here as text: the test must not need git).
const OLD_PIN = `function composerViewportPin() {
  const vv = window.visualViewport, b = document.body;
  if (!vv || !b || !b.style) return;
  const zoomed = !!(vv.scale && vv.scale >= 1.01);
  const off = !zoomed && vv.offsetTop > 1 ? Math.round(vv.offsetTop) : 0;
  const had = !!composerViewportPin.on;
  if (!off && !had) return;
  composerViewportPin.on = off > 0;
  if (off) {
    try { window.scrollTo(0, 0); } catch { }
    b.style.transform = \`translateY(\${off}px)\`;
  } else b.style.transform = '';
  if (typeof scrollChat === 'function') scrollChat();
}`;

// opts.honour: scrollTo(0, 0) really scrolls (Safari); false = iOS ignores it (home-screen app while the keyboard animates)
function page(pinSrc, opts) {
  const o = Object.assign({ honour: true }, opts);
  const calls = { scrollTo: [], scrollChat: 0, raf: [] };
  const st = { scrollY: 0 };
  const bodyStyle = {};
  let transform = '';
  Object.defineProperty(bodyStyle, 'transform', { get: () => transform, set: (v) => { transform = v; } });
  const px = () => { const m = /translateY\(([-\d.]+)px\)/.exec(transform); return m ? Number(m[1]) : 0; };
  const body = { style: bodyStyle, getBoundingClientRect() { const top = px() - st.scrollY; return { top, bottom: top + vv.height, height: vv.height }; } };
  const composer = { id: 'composer', getBoundingClientRect() { const r = body.getBoundingClientRect(); return { bottom: r.bottom - 2 }; }, classList: { toggle() {} } };
  const input = { id: 'msg-input', value: '', scrollHeight: 30, style: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
  const vv = { height: 844, width: 390, scale: 1, offsetTop: 0 };
  const win = {
    visualViewport: vv, innerHeight: 844, innerWidth: 390,
    get scrollY() { return st.scrollY; },
    scrollTo: (x, y) => { calls.scrollTo.push([x, y]); if (o.honour) st.scrollY = y; },
  };
  const props = {};
  const ctx = {
    window: win,
    document: { activeElement: null, body, documentElement: { style: { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } } } },
    $: (id) => (id === 'msg-input' ? input : id === 'composer' ? composer : null),
    teamSetupTight() {}, teamOfferSlotFit() {}, composerInputFit() {},
    scrollChat: () => { calls.scrollChat++; },
    requestAnimationFrame: (f) => { calls.raf.push(f); return calls.raf.length; },
  };
  vm.createContext(ctx);
  const align = pinSrc === js ? fnSrc(js, 'composerViewportAlign') + '\n' + fnSrc(js, 'composerViewportPin') + '\n' + fnSrc(js, 'composerKeyboardLine') : pinSrc;
  vm.runInContext(align + '\n' + fnSrc(js, 'composerTightPaint') + '\nthis.paint = composerTightPaint; this.pin = composerViewportPin;' + (pinSrc === js ? '\nthis.line = composerKeyboardLine;' : ''), ctx);
  const frame = () => { const q = calls.raf.splice(0); q.forEach(f => f()); };
  return { ctx, win, vv, st, body, bodyStyle, composer, input, calls, props, frame, top: () => body.getBoundingClientRect().top, bottom: () => body.getBoundingClientRect().bottom };
}
const NEW = js;
const open = (p, h, off, scrollY) => { p.vv.height = h; p.vv.offsetTop = off; if (scrollY !== undefined) p.st.scrollY = scrollY; p.ctx.document.activeElement = p.input; p.ctx.paint(); p.frame(); };

test('1. Safari-like (inner 844, visible 480 at 300, scrollTo honoured): body top 300, bottom 780', () => {
  const p = page(NEW);
  open(p, 480, 300, 300);
  assert.deepStrictEqual(p.calls.scrollTo.at(-1), [0, 0]);
  assert.strictEqual(p.st.scrollY, 0);
  assert.strictEqual(p.top(), 300);
  assert.strictEqual(p.bottom(), 780);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(300px)');
  assert.ok(p.calls.scrollChat >= 1);
});

test('2. Home-screen, scrollTo IGNORED (scrollY stays 120, offsetTop 300): body top lands on 300 (shift 420)', () => {
  const p = page(NEW, { honour: false });
  open(p, 480, 300, 120);
  assert.strictEqual(p.st.scrollY, 120);
  assert.strictEqual(p.top(), 300);
  assert.strictEqual(p.bottom(), 780);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(420px)');
  assert.strictEqual(p.ctx.pin.shift, 420);
});

test('3. Home-screen, layout viewport partly resized (inner 600, visible 480 at 0, scrollY 0): no transform', () => {
  const p = page(NEW);
  p.win.innerHeight = 600;
  open(p, 480, 0, 0);
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.calls.scrollTo.length, 0);
  assert.strictEqual(p.top(), 0);
});

test('4. Home-screen, layout resized AND iOS scrolled the document (scrollY 150, offsetTop 0, visible 480): shift 150, body top at 0', () => {
  const p = page(NEW, { honour: false });
  p.win.innerHeight = 480;
  open(p, 480, 0, 150);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(150px)');
  assert.strictEqual(p.top(), 0);
  assert.strictEqual(p.bottom(), 480);
});

test('5. The old blind code fails cases 2 and 4 (and passes the Safari case 1)', () => {
  const a = page(OLD_PIN + '\n', { honour: false });
  a.ctx.document.activeElement = a.input;
  a.vv.height = 480; a.vv.offsetTop = 300; a.st.scrollY = 120; a.ctx.paint(); a.frame();
  assert.notStrictEqual(a.top(), 300, 'old: body is 120 px above the visible top');
  assert.strictEqual(a.top(), 180);
  const b = page(OLD_PIN + '\n', { honour: false });
  b.win.innerHeight = 480; b.ctx.document.activeElement = b.input;
  b.vv.height = 480; b.vv.offsetTop = 0; b.st.scrollY = 150; b.ctx.paint(); b.frame();
  assert.strictEqual(b.top(), -150, 'old: nothing done, body top 150 above the visible top');
  const c = page(OLD_PIN + '\n', { honour: true });
  c.ctx.document.activeElement = c.input;
  c.vv.height = 480; c.vv.offsetTop = 300; c.st.scrollY = 300; c.ctx.paint();
  assert.strictEqual(c.top(), 300, 'old code was right on Safari');
});

test('6. Keyboard closes (visible 844 at 0, scrollY 0): transform cleared', () => {
  const p = page(NEW, { honour: false });
  open(p, 480, 300, 120);
  assert.ok(p.bodyStyle.transform);
  p.ctx.document.activeElement = null;
  p.st.scrollY = 0;
  open(p, 844, 0, 0);
  p.ctx.document.activeElement = null;
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.ctx.pin.shift, 0);
  assert.strictEqual(p.top(), 0);
});

test('7. Android (inner 480, visible 480 at 0, scrollY 0): no scrollTo, no transform, no chat scroll', () => {
  const p = page(NEW);
  p.win.innerHeight = 480;
  open(p, 480, 0, 0);
  p.ctx.pin(); p.frame();
  assert.strictEqual(p.calls.scrollTo.length, 0);
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.calls.scrollChat, 0);
  assert.strictEqual(p.calls.raf.length, 0, 'nothing to look at again');
});

test('8. Pinch-zoom clears a shift and stops', () => {
  const p = page(NEW);
  open(p, 480, 300, 300);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(300px)');
  const n = p.calls.scrollTo.length;
  p.vv.scale = 2; p.vv.offsetTop = 200; p.vv.height = 400;
  p.ctx.pin(); p.frame();
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.calls.scrollTo.length, n);
});

test('9. The input event re-aligns; the next frame catches a late iOS scroll; no feedback loop', () => {
  const p = page(NEW, { honour: false });
  open(p, 480, 300, 0);
  assert.strictEqual(p.top(), 300);
  // iOS scrolls on its own after the event (no event reached us): the box growing re-aligns
  p.st.scrollY = 80;
  assert.strictEqual(p.top(), 220);
  p.ctx.pin();   // what the 'input' listener runs
  assert.strictEqual(p.top(), 300);
  // a late scroll between the event and the next frame is caught by the frame
  p.st.scrollY = 40; p.frame();
  assert.strictEqual(p.top(), 300);
  assert.strictEqual(p.calls.raf.length, 0, 'the frame run does not schedule another');
  // one burst of events schedules one frame
  p.ctx.pin(); p.ctx.pin(); p.ctx.pin();
  assert.strictEqual(p.calls.raf.length, 1);
});

test('9b. a shift is clamped to 0..innerHeight and within 1 px of 0 is cleared', () => {
  const p = page(NEW, { honour: false });
  open(p, 480, 300, 5000);   // absurd scroll: clamped to the window height
  assert.strictEqual(p.ctx.pin.shift, 844);
  const q = page(NEW);
  open(q, 844, 0.6, 0);
  assert.strictEqual(q.bodyStyle.transform, '');
});

test('10. The diagnostic line: "Keyboard: inner 844, visible 480 at 300, scroll 0, shift 300, box bottom 778"', () => {
  const p = page(NEW);
  open(p, 480, 300, 300);
  assert.strictEqual(p.ctx.line(), 'inner 844, visible 480 at 300, scroll 0, shift 300, box bottom 778, seen 0 s ago');
  // the copied text carries it after the origin line, sanitised
  const C = require('../lib/ui-voice-call');
  const log = C.voiceCallLogCreate({ now: () => 0 });
  const lines = log.text({ origin: 'https://x.example', keyboard: p.ctx.line() }).split('\n');
  const k = lines.indexOf('Keyboard: inner 844, visible 480 at 300, scroll 0, shift 300, box bottom 778, seen 0 s ago');
  assert.ok(k > 0 && lines[k - 1] === 'origin: https://x.example');
  assert.ok(!log.text({}).includes('Keyboard:'), 'no line without numbers');
  assert.ok(log.text({ keyboard: 'http://evil/x' }).includes('Keyboard: (text removed)'));
});

test('11. After the keyboard closes the line still shows the saved open numbers, with "seen <N> s ago"', () => {
  const p = page(NEW);
  const T = 1700000000000;
  p.ctx.Date = { now: () => T };   // stub Date.now
  open(p, 480, 300, 300);
  assert.strictEqual(p.ctx.pin.lastOpen.t, T);
  // Copy call details closes the keyboard first: the live state is now the closed one
  p.st.scrollY = 0;
  open(p, 844, 0, 0);
  assert.strictEqual(p.ctx.pin.shift, 0);
  assert.strictEqual(p.ctx.line(), 'inner 844, visible 480 at 300, scroll 0, shift 300, box bottom 778, seen 0 s ago');
  p.ctx.Date.now = () => T + 3500;
  assert.strictEqual(p.ctx.line(), 'inner 844, visible 480 at 300, scroll 0, shift 300, box bottom 778, seen 3 s ago');
});

test('12. With no saved open state the line shows the current numbers, without "seen"', () => {
  const p = page(NEW);
  assert.strictEqual(p.ctx.pin.lastOpen, undefined);
  assert.strictEqual(p.ctx.line(), 'inner 844, visible 844 at 0, scroll 0, shift 0, box bottom 842');
  assert.ok(!p.ctx.line().includes('seen'));
});

test('13. Layout resized to the keyboard but offsetTop still reported (inner 480, visible 480 at 300, scroll 0): body top 0, shift cleared; the old code fails this', () => {
  const p = page(NEW);
  p.win.innerHeight = 480;
  open(p, 480, 300, 0);
  assert.strictEqual(p.top(), 0);
  assert.strictEqual(p.bottom(), 480, 'the composer sits on the visible bottom');
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.ctx.pin.shift || 0, 0, 'no shift applied');
  // the old code shifts by the full offsetTop and pushes the body under the keyboard
  const q = page(OLD_PIN + '\n');
  q.win.innerHeight = 480;
  open(q, 480, 300, 0);
  assert.strictEqual(q.top(), 300, 'old: the body is 300 px below the visible top');
});

test('14. Partly resized (inner 600, visible 480 at 300, scroll 0): the visible area cannot extend past the layout bottom, shift 120', () => {
  const p = page(NEW, { honour: false });
  p.win.innerHeight = 600;
  open(p, 480, 300, 0);
  assert.strictEqual(p.top(), 120);
  assert.strictEqual(p.bottom(), 600);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(120px)');
  assert.strictEqual(p.ctx.pin.shift, 120);
});

test('wiring: scroll (visual viewport and window) and the box\'s input event run the pin; the three voice-log copies agree', () => {
  assert.match(js, /vvPaint\.addEventListener\('scroll', composerViewportPin\)/);
  assert.match(js, /window\.addEventListener\('scroll', composerViewportPin\)/);
  assert.match(js, /input\.addEventListener\('input', composerViewportPin\)/);
  assert.match(js, /keyboard: typeof composerKeyboardLine === 'function' \? composerKeyboardLine\(\)/);
});
