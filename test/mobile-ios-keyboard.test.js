'use strict';
// iOS Safari / WebKit keyboard: the layout viewport keeps its full height and the browser scrolls the page to the focused box, so only
// visualViewport changes (height drops, offsetTop > 0). The body is sized to --vvh (the visual viewport's height) from the top of the document,
// so without a fix-up it sits above the visible area: a blank screen. composerTightPaint + composerViewportPin must bring it back.
// (Updated for the measuring pin: the fake body now reports a real rect top, as the pin reads it instead of assuming scrollTo worked.)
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

function page() {
  const props = {}, calls = { scrollTo: [], scrollChat: 0 };
  const bodyStyle = { transform: '' };
  let scrollY = 0;   // the pin now measures the body's real top (rect), so the fake body reports one: its translate minus the document's scroll
  const body = { style: bodyStyle, getBoundingClientRect: () => ({ top: (/translateY\(([-\d.]+)px\)/.exec(bodyStyle.transform) || [0, 0])[1] * 1 - scrollY }) };
  const input = { id: 'msg-input', value: '', scrollHeight: 30, style: {} };
  const composer = { id: 'composer', classList: { toggle() {} } };
  const vv = { height: 844, width: 390, scale: 1, offsetTop: 0 };
  const ctx = {
    window: { visualViewport: vv, innerHeight: 844, innerWidth: 390, scrollTo: (x, y) => { calls.scrollTo.push([x, y]); scrollY = y; }, get scrollY() { return scrollY; } },
    document: {
      activeElement: null, body,
      documentElement: { style: { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } } },
    },
    $: (id) => (id === 'msg-input' ? input : id === 'composer' ? composer : null),
    teamSetupTight() {}, teamOfferSlotFit() {}, composerInputFit() {},
    scrollChat: () => { calls.scrollChat++; },
    requestAnimationFrame() { return 0; },   // the pin's next-frame re-run is covered in mobile-ios-standalone-keyboard.test.js
  };
  vm.createContext(ctx);
  vm.runInContext(fnSrc(js, 'composerViewportAlign') + '\n' + fnSrc(js, 'composerViewportPin') + '\n' + fnSrc(js, 'composerTightPaint') + '\nthis.paint = composerTightPaint; this.pin = composerViewportPin;', ctx);
  return { ctx, vv, input, props, bodyStyle, calls, setScroll: (y) => { scrollY = y; } };
}

test('iOS keyboard opens: shell is 480 tall, document scrolled back to 0,0, body shifted by offsetTop, chat kept at the bottom', () => {
  const p = page();
  p.ctx.paint();
  assert.strictEqual(p.props['--vvh'], '844px');
  assert.strictEqual(p.calls.scrollTo.length, 0);
  assert.strictEqual(p.bodyStyle.transform, '');
  // keyboard: the browser scrolled the page 300 px, the layout viewport is still 844
  p.ctx.document.activeElement = p.input;
  p.vv.height = 480; p.vv.offsetTop = 300; p.setScroll(300);
  p.ctx.paint();   // visualViewport 'resize' / focus
  assert.strictEqual(p.props['--vvh'], '480px');
  assert.deepStrictEqual(p.calls.scrollTo.at(-1), [0, 0]);
  assert.strictEqual(p.bodyStyle.transform, 'translateY(300px)');
  assert.ok(p.calls.scrollChat >= 1, 'chat list scrolled to the bottom');
  // visualViewport 'scroll' (the browser pans further)
  p.vv.offsetTop = 320; p.setScroll(320); p.ctx.pin();
  assert.strictEqual(p.bodyStyle.transform, 'translateY(320px)');
  assert.deepStrictEqual(p.calls.scrollTo.at(-1), [0, 0]);
});

test('iOS keyboard closes: full height again and no shift', () => {
  const p = page();
  p.ctx.document.activeElement = p.input;
  p.vv.height = 480; p.vv.offsetTop = 300; p.setScroll(300); p.ctx.paint();
  p.ctx.document.activeElement = null;
  p.setScroll(0);
  p.vv.height = 844; p.vv.offsetTop = 0; p.ctx.paint();
  assert.strictEqual(p.props['--vvh'], '844px');
  assert.strictEqual(p.bodyStyle.transform, '');
});

test('Android: the layout viewport itself shrinks (offsetTop 0): no scroll fix-up, no translation', () => {
  const p = page();
  p.ctx.document.activeElement = p.input;
  p.ctx.window.innerHeight = 480; p.vv.height = 480; p.vv.offsetTop = 0;
  p.ctx.paint(); p.ctx.pin();
  assert.strictEqual(p.props['--vvh'], '480px');
  assert.strictEqual(p.calls.scrollTo.length, 0);
  assert.strictEqual(p.bodyStyle.transform, '');
  assert.strictEqual(p.calls.scrollChat, 0);
});

test('a pinch-zoomed page (scale > 1, offsetTop > 0) is not shifted', () => {
  const p = page();
  p.vv.scale = 2; p.vv.offsetTop = 200; p.vv.height = 400; p.setScroll(200);
  p.ctx.paint();
  assert.strictEqual(p.calls.scrollTo.length, 0);
  assert.strictEqual(p.bodyStyle.transform, '');
});

test('the handlers are wired: visualViewport resize -> composerTightPaint, scroll -> composerViewportPin', () => {
  assert.match(js, /vvPaint\.addEventListener\('resize', composerTightPaint\)/);
  assert.match(js, /vvPaint\.addEventListener\('scroll', composerViewportPin\)/);
});
