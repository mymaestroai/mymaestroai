'use strict';
// Button contrast: the text on every filled button (main, its hover, red, its hover, Approve) reaches 4.5 to 1 on its fill,
// in the default look (dark), Simple (dark and light), Broadsheet and Quiet Page, on the computer and on the phone. The fills are
// shared variables (--accent-fill, --error-fill and their hovers); --accent itself stays as it is (it is also the TEXT colour on cards).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const desktop = read('index.html');
const phone = read('mobile.html');
const broadsheet = read('looks/broadsheet.css');
const quiet = read('looks/quiet.css');

// The text of the block that starts with this exact selector line (up to its closing brace; comments removed).
function block(src, selector, from = 0) {
  const at = src.indexOf(selector + ' {', from);
  assert.ok(at >= 0, 'block not found: ' + selector);
  const open = src.indexOf('{', at);
  const close = src.indexOf('}', open);
  return src.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, '');
}
function vars(text) {
  const out = {};
  for (const m of text.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) out[m[1]] = m[2].trim();
  return out;
}
const rootOf = (src) => vars(block(src, ':root'));
const merge = (...layers) => Object.assign({}, ...layers);

function lum(hex) {
  const h = hex.replace('#', '');
  const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// Effective variables of each theme x look, per page: the page's :root, then the page's Simple blocks, then the look's blocks
// (a look block wins over the page's, as its selector is more specific).
function themes(page) {
  const src = page === 'desktop' ? desktop : phone;
  const root = rootOf(src);
  const simple = vars(block(src, 'html.mm-simple', src.indexOf(page === 'desktop' ? 'id="simple-mode-css"' : 'id="simple-css"')));
  const simpleLight = vars(block(src, 'html.mm-simple.mm-light', src.indexOf(page === 'desktop' ? 'id="simple-mode-css"' : 'id="simple-css"')));
  const bsAdv = vars(block(broadsheet, 'html[data-look="broadsheet"]:not(.mm-simple)'));
  const bsSimple = vars(block(broadsheet, 'html[data-look="broadsheet"].mm-simple,\nhtml[data-look="broadsheet"].mm-simple.mm-light'));
  const qAdvLight = vars(block(quiet, 'html[data-look="quiet"]:not(.mm-simple)'));
  const qAdvDark = vars(block(quiet, 'html[data-look="quiet"].mm-dark:not(.mm-simple)'));
  const qSimLight = vars(block(quiet, 'html[data-look="quiet"].mm-simple.mm-light'));
  const qSimDark = vars(block(quiet, 'html[data-look="quiet"].mm-simple.mm-dark'));
  return {
    'default Advanced (dark)': merge(root),
    'default Simple dark': merge(root, simple),
    'default Simple light': merge(root, simple, simpleLight),
    'Broadsheet Advanced': merge(root, bsAdv),
    'Broadsheet Simple': merge(root, simple, bsSimple),
    'Quiet Advanced light': merge(root, qAdvLight),
    'Quiet Advanced dark': merge(root, qAdvDark),
    'Quiet Simple light': merge(root, simple, simpleLight, qSimLight),
    'Quiet Simple dark': merge(root, simple, qSimDark),
  };
}

// text variable, fill variable per button, per page
const PAIRS = {
  desktop: {
    'main fill': ['--on-color-text', '--accent-fill'],
    'main hover': ['--on-color-text', '--accent-fill-hover'],
    'red fill': ['--on-error', '--error-fill'],
    'red hover': ['--on-error', '--error-fill-hover'],
    'Approve': ['--approval-actions-approve-text', '--success'],
  },
  phone: {
    'main fill': ['--on-accent', '--accent-fill'],
    'main hover': ['--on-accent', '--accent-fill-hover'],
    'red fill': ['--on-error', '--error-fill'],
    'red hover': ['--on-error', '--error-fill-hover'],
    'Approve': ['--on-warning', '--success'],
  },
};

for (const page of ['desktop', 'phone']) {
  const all = themes(page);
  test(`${page}: every filled button's text reaches 4.5 to 1 on its fill, in every theme and look`, () => {
    const table = [];
    for (const [theme, v] of Object.entries(all)) {
      for (const [button, [textVar, fillVar]] of Object.entries(PAIRS[page])) {
        const text = v[textVar];
        const fill = v[fillVar];
        assert.match(String(text), /^#[0-9a-f]{3,6}$/i, `${page} ${theme}: ${textVar} is not a hex colour (${text})`);
        assert.match(String(fill), /^#[0-9a-f]{3,6}$/i, `${page} ${theme}: ${fillVar} is not a hex colour (${fill})`);
        const r = ratio(text, fill);
        table.push(`${theme} | ${button} | ${text} on ${fill} = ${r.toFixed(2)}`);
        assert.ok(r >= 4.5, `${page} ${theme}: ${button} ${text} on ${fill} is ${r.toFixed(2)} (needs 4.5)`);
      }
    }
    assert.strictEqual(table.length, 9 * 5);
    if (process.env.SHOW_RATIOS) console.log(page + '\n' + table.join('\n'));
  });
}

test('--accent stays as it was (it is also the text colour of links and "<Name> is asking" on cards); the fills are separate', () => {
  for (const src of [desktop, phone]) {
    const root = rootOf(src);
    assert.strictEqual(root['--accent'], '#3D7BFF');
    assert.strictEqual(root['--accent-fill'], '#2563EB');
    assert.strictEqual(root['--accent-fill-hover'], '#1D4ED8');
    assert.strictEqual(root['--error-fill'], '#C62828');
    assert.strictEqual(root['--error-fill-hover'], '#B3261E');
    assert.strictEqual(root['--on-error'], '#fff');
  }
  assert.strictEqual(vars(block(desktop, 'html.mm-simple', desktop.indexOf('id="simple-mode-css"')))['--accent-fill'], '#7556CC');
  assert.strictEqual(vars(block(desktop, 'html.mm-simple', desktop.indexOf('id="simple-mode-css"')))['--accent-fill-hover'], '#5B3FAF');
  assert.strictEqual(vars(block(phone, 'html.mm-simple', phone.indexOf('id="simple-css"')))['--accent-fill'], '#7556CC');
  assert.strictEqual(vars(block(phone, 'html.mm-simple', phone.indexOf('id="simple-css"')))['--accent-fill-hover'], '#5B3FAF');
});

test('Broadsheet and Quiet map the fills to their own accent and error colours, and Simple sets the on-colours Approve needs', () => {
  const same = (look, sel) => {
    const v = vars(block(look, sel));
    assert.strictEqual(v['--accent-fill'], v['--accent'], sel);
    assert.strictEqual(v['--accent-fill-hover'], v['--accent-hover'], sel);
    assert.strictEqual(v['--error-fill'], v['--error'], sel);
    return v;
  };
  same(broadsheet, 'html[data-look="broadsheet"]:not(.mm-simple)');
  same(quiet, 'html[data-look="quiet"]:not(.mm-simple)');
  same(quiet, 'html[data-look="quiet"].mm-dark:not(.mm-simple)');
  same(quiet, 'html[data-look="quiet"].mm-simple.mm-light');
  same(quiet, 'html[data-look="quiet"].mm-simple.mm-dark');
  const bs = same(broadsheet, 'html[data-look="broadsheet"].mm-simple,\nhtml[data-look="broadsheet"].mm-simple.mm-light');
  const qs = vars(block(quiet, 'html[data-look="quiet"].mm-simple.mm-light'));
  for (const v of [bs, qs]) {
    for (const name of ['--on-color-text', '--on-accent', '--on-error', '--approval-actions-approve-text']) {
      assert.match(v[name] || '', /^#fff(fff)?$/i, name);
    }
  }
});

test('the listed filled buttons use the shared fill variables, not --accent, --brand-violet or --error', () => {
  const has = (src, re, what) => assert.match(src, re, what);
  // computer
  has(desktop, /#question-submit \{[^}]*background: var\(--accent-fill\)/, '#question-submit');
  has(desktop, /#question-submit:hover:not\(:disabled\) \{ background: var\(--accent-fill-hover\)/, '#question-submit hover');
  has(desktop, /#question-submit\.question-danger, html\.mm-simple #question-submit\.question-danger \{ background: var\(--error-fill\); color: var\(--on-error\)/, 'danger');
  has(desktop, /question-danger:hover:not\(:disabled\)[^{]*\{ background: var\(--error-fill-hover\)/, 'danger hover');
  has(desktop, /\.input-area button \{\s*padding: 10px 20px; background: var\(--accent-fill\)/, 'Send');
  has(desktop, /\.input-area button:hover \{ background: var\(--accent-fill-hover\)/, 'Send hover');
  has(desktop, /html\.mm-simple \.input-area \[id\^="send-"\] \{ background: var\(--accent-fill\)/, 'Simple Send');
  has(desktop, /html\.mm-simple \.input-area \[id\^="send-"\]:hover \{ background: var\(--accent-fill-hover\)/, 'Simple Send hover');
  has(desktop, /html\.mm-simple #question-submit \{ background: var\(--accent-fill\)/, 'Simple #question-submit');
  has(desktop, /\.question-custom button \{\s*background: var\(--accent-fill\)/, 'custom answer button');
  has(desktop, /\.question-custom button:hover \{ background: var\(--accent-fill-hover\)/, 'custom answer hover');
  has(desktop, /\.approval-actions \.deny \{ background: var\(--error-fill\); color: var\(--on-error\)/, 'Deny');
  // phone
  has(phone, /\.question \.qsubmit \{[^}]*background: var\(--accent-fill\); color: var\(--on-accent\)/, '.qsubmit');
  has(phone, /\.question \.qsubmit\.qdanger, html\.mm-simple \.question \.qsubmit\.qdanger \{ background: var\(--error-fill\); color: var\(--on-error\)/, '.qdanger');
  has(phone, /#send-btn \{[^}]*background: var\(--accent-fill\); color: var\(--on-accent\)/, '#send-btn');
  has(phone, /#send-btn\.stop \{ background: var\(--error-fill\); color: var\(--on-error\)/, '#send-btn.stop');
  has(phone, /#approval-sheet \.abtns \.deny \{ background: var\(--error-fill\); color: var\(--on-error\)/, 'phone Deny');
  has(phone, /\.qcustom button \{[^}]*background: var\(--accent-fill\)/, 'phone custom answer');
  has(phone, /html\.mm-simple \.question \.qsubmit \{[^}]*background: var\(--accent-fill\)/, 'phone Simple qsubmit');
  // no filled button left on the lighter blue or the old red with white text
  for (const [name, src] of [['index.html', desktop], ['mobile.html', phone]]) {
    assert.doesNotMatch(src, /background: var\(--accent\)[^;}]*;\s*color: var\(--on-(color-text|accent)\)/, name + ': a filled button still uses --accent');
    assert.doesNotMatch(src, /background: var\(--brand-violet\)[^;}]*;\s*color: var\(--on-color-text\)/, name + ': a Simple filled button still uses --brand-violet');
    assert.doesNotMatch(src, /background: var\(--error\); color: var\(--on-(color-text|error)\)/, name + ': a filled red button still uses --error');
  }
});

test('hover on a filled button only gets darker (never the lighter --accent-hover), and disabled buttons keep their opacity', () => {
  assert.doesNotMatch(desktop, /(\.input-area button|\.question-custom button|\.st-btn|\.gs-btn|\.file-card \.fc-download):hover \{ background: var\(--accent-hover\)/);
  assert.doesNotMatch(desktop, /html\.mm-simple \.input-area \[id\^="send-"\]:hover \{ background: var\(--simple-accent-hover\)/);
  assert.match(desktop, /#question-submit:disabled \{ opacity: 0\.45/);
  assert.match(desktop, /\.input-area button:disabled \{[^}]*opacity: 0\.5/);
  assert.match(desktop, /\.approval-actions button:disabled \{ opacity: 0\.5/);
  assert.match(phone, /\.question \.qsubmit:disabled \{ opacity: 0\.45/);
  assert.match(phone, /#send-btn:disabled \{ opacity: \.5/);
});

test('Tasks: the Stop confirm (.tv-danger) uses the shared red fill with white text, darker on hover (was a light red, about 2.5:1)', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
  assert.match(css, /\.tv-danger \{ background: var\(--error-fill, #C62828\); color: var\(--on-error, #fff\); border-color: var\(--error-fill, #C62828\); \}/);
  assert.match(css, /\.tv-danger:hover:not\(:disabled\) \{ background: var\(--error-fill-hover, #B3261E\)/);
  assert.ok(!/\.tv-danger \{ background: var\(--tv-fail-fg\)/.test(css), 'not the light red');
});
