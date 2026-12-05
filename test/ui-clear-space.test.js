'use strict';
// "Clear space" on the disk health item: the panel on the computer (app.js) and the phone (mobile.js). The shared block is lifted out of both
// pages and run against stand-ins (the ui-*.test.js pattern); nothing here touches a hub or data/.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const mobile = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const reviewSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-review.js'), 'utf8');
const BEGIN = '// ── clear space (begin) ──', END = '// ── clear space (end) ──';
const block = (src) => {
  const i = src.indexOf(BEGIN), j = src.indexOf(END, i + 1);
  assert.ok(i > 0 && j > i, 'clear space block found');
  return src.slice(i, j + END.length);
};
const APP = block(app), MOBILE = block(mobile);
const ESC_APP = app.match(/^\s*const esc = \(s\) => .*$/m)[0];
const ESC_MOBILE = mobile.match(/^function esc\(s\) \{[\s\S]*?\n\}/m)[0];

test('the block is the same text on the computer and the phone', () => {
  assert.strictEqual(APP, MOBILE);
});

test('every visible string is in both pages, spelled the same', () => {
  const words = ['Clear space', 'Looking for files that are safe to remove...', 'Nothing found that is safe to remove automatically.', 'Empty it now',
    'Large, not safe to remove automatically', 'These are listed so you can see where the space went; nothing here is removed.',
    'Remove selected', 'Remove for good', 'Cancel', 'Not removed: ', 'Freed '];
  for (const w of words) { assert.ok(app.includes(w), `app.js: ${w}`); assert.ok(mobile.includes(w), `mobile.js: ${w}`); }
});

// ── a stand-in page ──
function makeEnv({ admin = true, esc, routes = {}, ask = true } = {}) {
  const calls = [], handlers = {}, dialogs = [], sources = {};
  const el = (name) => ({ name, innerHTML: '', textContent: '', disabled: false, dataset: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; }, closest: () => null });
  const parts = { body: el('body'), remove: el('remove'), total: el('total'), msg: el('msg') };
  const root = el('root');
  root.querySelector = (s) => (s === '[data-cs-body]' ? parts.body : s === '[data-cs="remove"]' ? parts.remove : s === '[data-cs-total]' ? parts.total : s === '[data-cs-msg]' ? parts.msg : null);
  const document = {
    body: { appendChild(d) { dialogs.push(d); } },
    createElement: () => {
      const d = { style: {}, attrs: {}, listeners: {}, innerHTML: '', showModalCalls: 0, showCalls: 0, cancelFocused: null,
        setAttribute(k, v) { d.attrs[k] = v; }, getAttribute(k) { return k in d.attrs ? d.attrs[k] : null; },
        addEventListener(t, f) { d.listeners[t] = f; }, showModal() { d.showModalCalls++; }, show() { d.showCalls++; },
        close() {}, remove() {}, querySelectorAll: () => [],
        querySelector: (s) => (s === '[data-cs-no]' ? { focus() { d.cancelFocused = true; } } : null),
      };
      return d;
    },
    addEventListener(t, f) { handlers[t] = f; },
  };
  const fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined });
    const r = routes[key];
    assert.ok(r, `no route for ${key}`);
    const v = typeof r === 'function' ? r() : r;
    return { ok: v.status >= 200 && v.status < 300, status: v.status, json: async () => v.body };
  };
  let refreshed = 0;
  const make = new Function('document', 'fetch', 'window', 'refresh', 'sh', `${esc}\n${APP}\nfunction csIsAdmin() { return ${admin}; }\nfunction csMakeShell() { return sh; }\nfunction csRefreshHealth() { refresh(); }\nreturn { csOpen, csPanelHtml, csConfirmHtml, csBytes, csAge, csShort, csIsDiskItem, csAttach, csButtonHtml };`);
  const sh = { root, close() {}, onClose: null };
  const S = make(document, fetch, {}, () => { refreshed++; }, sh);
  return { S, calls, parts, root, dialogs, refreshedCount: () => refreshed, sources };
}
const flush = () => new Promise((r) => setTimeout(r, 5));

const SCAN = {
  items: [], approx: false, scannedAt: 'x', totals: { safeBytes: 0, byCategory: {} },
  categories: [
    { category: 'models-removed', label: 'Local model files already set aside', bytes: 3221225472, items: [{ id: 'a1', category: 'models-removed', label: 'm', path: '/home/u/hub/models/.removed/big-model.gguf', bytes: 3221225472, ageDays: 12 }] },
    { category: 'job-logs', label: 'Finished job logs <b>x</b>', bytes: 5242880, items: [{ id: 'b2', category: 'job-logs', label: 'j', path: '/data/jobs/"><img src=x onerror=alert(1)>', bytes: 5242880, ageDays: 20 }] },
  ],
  notSafe: Array.from({ length: 12 }, (_, i) => ({ path: `/home/u/big/folder${i}`, bytes: (12 - i) * 1073741824 })),
};

test('the sizes and ages read the way the spec says', () => {
  const { S } = makeEnv({ esc: ESC_APP });
  assert.strictEqual(S.csBytes(13314398617), '12.4 GB');
  assert.strictEqual(S.csBytes(5242880), '5 MB');
  assert.strictEqual(S.csAge(12), '12 days old');
  assert.strictEqual(S.csAge(1), '1 day old');
  assert.strictEqual(S.csShort('/home/u/hub/models/.removed/big.gguf'), '…/models/.removed/big.gguf');
  assert.strictEqual(S.csShort('/a/b'), '/a/b');
});

test('the button is for the disk item only (and not for one that could not be read)', () => {
  const { S } = makeEnv({ esc: ESC_APP });
  assert.ok(S.csIsDiskItem({ id: 'health-disk-install+data', check: 'disk', level: 'warn' }));
  assert.ok(!S.csIsDiskItem({ id: 'health-memory', check: 'memory', level: 'warn' }));
  assert.ok(!S.csIsDiskItem({ id: 'health-disk-error-data', check: 'disk', level: 'unknown' }));
  assert.ok(!S.csIsDiskItem({ id: 'health-disk-error-data', check: 'disk', level: 'warn' }));
  assert.ok(!S.csIsDiskItem(null));
});

test('the button goes into the disk row for an admin, and nowhere for anyone else', () => {
  for (const admin of [true, false]) {
    const { S } = makeEnv({ esc: ESC_APP, admin });
    const rows = [{ appended: [], appendChild(x) { this.appended.push(x); } }, { appended: [], appendChild(x) { this.appended.push(x); } }];
    const el = { querySelectorAll: () => rows };
    // the stand-in createElement returns an element without a first child: give the holder one
    const items = [{ id: 'health-memory', check: 'memory', level: 'warn' }, { id: 'health-disk-data', check: 'disk', level: 'warn' }];
    try { S.csAttach(el, items); } catch { /* the holder stand-in has no firstChild; what matters is which rows were touched */ }
    assert.strictEqual(rows[0].appended.length, 0);
    assert.strictEqual(rows[1].appended.length, admin ? 1 : 0);
  }
});

test('the panel: headings with totals, a checkbox per item, Empty it now only at the set-aside models, top 10 not safe, no buttons there', () => {
  for (const [esc, ESC] of [[ESC_APP, 'app'], [ESC_MOBILE, 'mobile']]) {
    const { S } = makeEnv({ esc });
    const html = S.csPanelHtml(SCAN, new Set(['a1']));
    assert.ok(html.includes('Local model files already set aside'), ESC);
    assert.ok(html.includes('3.0 GB'), ESC);
    assert.strictEqual((html.match(/Empty it now/g) || []).length, 1, ESC);
    assert.ok(html.indexOf('Empty it now') < html.indexOf('Finished job logs'), 'the button sits at the models heading');
    assert.strictEqual((html.match(/type="checkbox"/g) || []).length, 2);
    assert.ok(/data-cs-id="a1" checked|data-cs-id="a1"[^>]* checked/.test(html));
    assert.ok(html.includes('title="/home/u/hub/models/.removed/big-model.gguf"'), 'the full path is in the title');
    assert.ok(html.includes('…/models/.removed/big-model.gguf'));
    assert.ok(html.includes('12 days old') && html.includes('20 days old'));
    const ns = html.slice(html.indexOf('Large, not safe to remove automatically'));
    assert.ok(ns.includes('These are listed so you can see where the space went; nothing here is removed.'));
    assert.strictEqual((ns.match(/folder\d+/g) || []).length / 2, 10, 'ten folders (each path shows in title and text)');
    assert.ok(!ns.includes('<button') && !ns.includes('<input'));
    // every path and label is escaped: no live markup from a name
    assert.ok(!html.includes('<img') && !html.includes('<b>x</b>'), ESC);
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
    assert.ok(!html.includes('"><img'));
  }
});

test('an empty scan says so', () => {
  const { S } = makeEnv({ esc: ESC_APP });
  assert.ok(S.csPanelHtml({ categories: [{ category: 'caches', label: 'c', bytes: 0, items: [] }], notSafe: [] }, new Set()).includes('Nothing found that is safe to remove automatically.'));
});

test('the confirm lists EVERY path with its size and the total, and offers the two buttons', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `i${i}`, path: `/very/long/path/number/${i}/<script>`, bytes: 1048576 * (i + 1) }));
  for (const esc of [ESC_APP, ESC_MOBILE]) {
    const { S } = makeEnv({ esc });
    const html = S.csConfirmHtml(items, 123456789);
    for (const i of items) assert.ok(html.includes(`/very/long/path/number/${items.indexOf(i)}/&lt;script&gt;`), i.path);
    assert.strictEqual((html.match(/<li/g) || []).length, 40, 'no path is cut off');
    assert.ok(html.includes('Total: 118 MB'));
    assert.ok(html.includes('Remove for good') && html.includes('Cancel'));
    assert.ok(!html.includes('<script>'));
  }
});

test('Remove selected is disabled until something is ticked, then shows the total; preview -> confirm -> remove -> result line', async () => {
  const routes = {
    'GET /api/system-health/disk-space': () => ({ status: 200, body: SCAN }),
    'POST /api/system-health/disk-space/preview': { status: 200, body: { token: 'tok', items: [{ id: 'b2', path: '/data/jobs/x', bytes: 5242880 }], totalBytes: 5242880 } },
    'POST /api/system-health/disk-space/remove': { status: 200, body: { removed: [{ id: 'b2' }], failed: [{ id: 'a1', why: 'gone or no longer safe', path: '/home/u/hub/models/.removed/big-model.gguf' }], freedBytes: 13314398617 } },
  };
  const env = makeEnv({ esc: ESC_APP, routes });
  await env.S.csOpen();
  assert.ok(env.parts.body.innerHTML.includes('Local model files already set aside'));
  assert.strictEqual(env.parts.remove.disabled, true, 'nothing ticked yet');
  const tick = (id, on) => env.root.listeners.change({ target: { closest: () => ({ getAttribute: () => id, checked: on }) } });
  const press = (what) => env.root.listeners.click({ target: { closest: () => ({ dataset: { cs: what } }) }, preventDefault() {} });
  tick('b2', true);
  assert.strictEqual(env.parts.remove.disabled, false);
  assert.strictEqual(env.parts.total.textContent, '5 MB selected');
  tick('a1', true);
  assert.strictEqual(env.parts.total.textContent, '3.0 GB selected');
  tick('a1', false);
  press('remove');
  await flush();
  // the confirm dialog is up: nothing was removed yet
  assert.deepStrictEqual(env.calls.map((c) => c.key), ['GET /api/system-health/disk-space', 'POST /api/system-health/disk-space/preview']);
  assert.deepStrictEqual(env.calls[1].body, { ids: ['b2'] });
  const dlg = env.dialogs[env.dialogs.length - 1];
  assert.ok(dlg.innerHTML.includes('/data/jobs/x') && dlg.innerHTML.includes('Total: 5 MB'));
  dlg.listeners.click({ target: { closest: () => ({ dataset: { csYes: '1' } }) } });
  await flush();
  assert.deepStrictEqual(env.calls[2], { key: 'POST /api/system-health/disk-space/remove', body: { token: 'tok' } });
  assert.ok(env.parts.msg.innerHTML.includes('Freed 12.4 GB.'));
  assert.ok(env.parts.msg.innerHTML.includes('Not removed: /home/u/hub/models/.removed/big-model.gguf: gone or no longer safe'));
  assert.strictEqual(env.calls.filter((c) => c.key === 'GET /api/system-health/disk-space').length, 2, 'the list is read again');
  assert.strictEqual(env.refreshedCount(), 1, 'the health refreshes');
});

test('Cancel in the confirm removes nothing', async () => {
  const routes = {
    'GET /api/system-health/disk-space': { status: 200, body: SCAN },
    'POST /api/system-health/disk-space/preview': { status: 200, body: { token: 'tok', items: [{ id: 'b2', path: '/data/jobs/x', bytes: 1 }], totalBytes: 1 } },
  };
  const env = makeEnv({ esc: ESC_APP, routes });
  await env.S.csOpen();
  env.root.listeners.change({ target: { closest: () => ({ getAttribute: () => 'b2', checked: true }) } });
  env.root.listeners.click({ target: { closest: () => ({ dataset: { cs: 'remove' } }) } });
  await flush();
  env.dialogs[env.dialogs.length - 1].listeners.click({ target: { closest: () => ({ dataset: { csNo: '1' } }) } });
  await flush();
  assert.ok(!env.calls.some((c) => c.key.endsWith('/remove')));
});

test('the confirm opens with showModal (not show), centred, and the keyboard starts on Cancel', async () => {
  const routes = {
    'GET /api/system-health/disk-space': { status: 200, body: SCAN },
    'POST /api/system-health/disk-space/preview': { status: 200, body: { token: 'tok', items: [{ id: 'b2', path: '/data/jobs/x', bytes: 1 }], totalBytes: 1 } },
  };
  const env = makeEnv({ esc: ESC_APP, routes });
  await env.S.csOpen();
  env.root.listeners.change({ target: { closest: () => ({ getAttribute: () => 'b2', checked: true }) } });
  env.root.listeners.click({ target: { closest: () => ({ dataset: { cs: 'remove' } }) } });
  await flush();
  const dlg = env.dialogs[env.dialogs.length - 1];
  assert.strictEqual(dlg.showModalCalls, 1, 'opened with showModal');
  assert.strictEqual(dlg.showCalls, 0, 'not with the plain show()');
  assert.ok(dlg.style.cssText.includes('margin:auto'), 'centred: margin auto');
  assert.strictEqual(dlg.getAttribute('class'), 'cs-confirm', 'the centring and backdrop rules hang off .cs-confirm');
  assert.ok(dlg.cancelFocused, 'Cancel has the keyboard focus on open');
});

test('the confirm is a centred modal on both pages: margin:auto and a dimmed ::backdrop', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const mobileHtml = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
  for (const [src, name] of [[index, 'index.html'], [mobileHtml, 'mobile.html']]) {
    assert.ok(src.includes('.cs-confirm { margin: auto; }'), `${name}: centred by margin auto`);
    assert.ok(/\.cs-confirm::backdrop\s*\{[^}]*background:\s*var\(--overlay/.test(src), `${name}: dimmed backdrop`);
  }
});

test('Escape (the dialog cancel event) closes the confirm and removes nothing', async () => {
  const routes = {
    'GET /api/system-health/disk-space': { status: 200, body: SCAN },
    'POST /api/system-health/disk-space/preview': { status: 200, body: { token: 'tok', items: [{ id: 'b2', path: '/data/jobs/x', bytes: 1 }], totalBytes: 1 } },
  };
  const env = makeEnv({ esc: ESC_APP, routes });
  await env.S.csOpen();
  env.root.listeners.change({ target: { closest: () => ({ getAttribute: () => 'b2', checked: true }) } });
  env.root.listeners.click({ target: { closest: () => ({ dataset: { cs: 'remove' } }) } });
  await flush();
  const dlg = env.dialogs[env.dialogs.length - 1];
  dlg.listeners.cancel({ preventDefault() {} });
  await flush();
  assert.ok(!env.calls.some((c) => c.key.endsWith('/remove')), 'Escape removes nothing');
});

test('the phone styles Empty it now and Remove selected (and the confirm buttons) as real buttons, with the same words as the computer', () => {
  const mobileHtml = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
  // the phone page has no .st-test-btn rule; .cs-btn gives the phone's normal sheet-button look to these controls
  assert.ok(/#clear-space-sheet \.cs-btn \{[^}]*min-height:\s*44px[^}]*border:/.test(mobileHtml), 'the sheet buttons get the phone button look');
  assert.ok(/#clear-space-sheet \.cs-btn\[disabled\] \{[^}]*opacity/.test(mobileHtml), 'the disabled state still reads as a button');
  assert.ok(/\.cs-confirm \.cs-btn \{[^}]*min-height:\s*44px[^}]*border:/.test(mobileHtml), 'the confirm buttons get the phone button look');
  // the words sit on classed buttons in the shared block, the same on both pages
  assert.ok(APP.includes('class="st-test-btn cs-btn" data-cs="empty">Empty it now</button>'), 'app.js: Empty it now is a button');
  assert.ok(APP.includes('class="st-test-btn cs-btn" data-cs="remove" disabled>Remove selected</button>'), 'app.js: Remove selected is a button');
  assert.strictEqual(APP, MOBILE, 'both pages share the same block, so the phone has the same words');
});

test('Empty it now uses the empty-removed routes with the same confirm', async () => {
  const routes = {
    'GET /api/system-health/disk-space': { status: 200, body: SCAN },
    'POST /api/system-health/disk-space/empty-removed/preview': { status: 200, body: { token: 't2', items: [{ id: 'a1', path: '/home/u/hub/models/.removed/big-model.gguf', bytes: 3221225472 }], totalBytes: 3221225472 } },
    'POST /api/system-health/disk-space/empty-removed/remove': { status: 200, body: { removed: [{ id: 'a1' }], failed: [], freedBytes: 3221225472 } },
  };
  const env = makeEnv({ esc: ESC_APP, routes });
  await env.S.csOpen();
  env.root.listeners.click({ target: { closest: () => ({ dataset: { cs: 'empty' } }) } });
  await flush();
  assert.deepStrictEqual(env.calls[1], { key: 'POST /api/system-health/disk-space/empty-removed/preview', body: {} });
  const dlg = env.dialogs[env.dialogs.length - 1];
  assert.ok(dlg.innerHTML.includes('big-model.gguf') && dlg.innerHTML.includes('Total: 3.0 GB'));
  dlg.listeners.click({ target: { closest: () => ({ dataset: { csYes: '1' } }) } });
  await flush();
  assert.ok(env.parts.msg.innerHTML.includes('Freed 3.0 GB.'));
});

test('a non-admin never opens the panel', async () => {
  const env = makeEnv({ esc: ESC_APP, admin: false });
  await env.S.csOpen();
  assert.strictEqual(env.calls.length, 0);
});

test('a 403 on the scan says only an admin can do this', async () => {
  const env = makeEnv({ esc: ESC_APP, routes: { 'GET /api/system-health/disk-space': { status: 403, body: { error: 'admin_only' } } } });
  await env.S.csOpen();
  assert.ok(env.parts.body.innerHTML.includes('Only an admin can clear space.'));
});

test('the pages wire the button to the disk item: hlRender, the review list, the phone banner and the review mapping', () => {
  assert.ok(app.includes("if (typeof csAttach === 'function') csAttach(el, items);"));
  assert.ok(app.includes("if (f.kind === 'clear-space') return ` ${csButtonHtml()}`;"));
  assert.ok(app.includes("document.addEventListener('click', csHealthButtonClick);"));
  assert.ok(mobile.includes("f && f.kind === 'clear-space'"));
  assert.ok(mobile.includes('data-clear-space="1">Clear space</button>'));
  assert.ok(mobile.includes("document.addEventListener('click', csHealthButtonClick);"));
  assert.ok(/isDiskItem\(i\)\) p\.fix = \{ label: 'Clear space', kind: 'clear-space' \}/.test(reviewSrc));
});

test('the review mapping gives the fix to the disk item only', () => {
  const RV = require('../lib/ui-review.js');
  const r = RV.build({ now: 1, health: { items: [
    { id: 'health-disk-data', check: 'disk', level: 'critical', title: 'Disk almost full', detail: 'd', fix: 'f' },
    { id: 'health-memory', check: 'memory', level: 'critical', title: 'Memory', detail: 'd', fix: 'f' },
  ] } });
  const disk = r.problems.find((p) => p.id === 'health:health-disk-data'), mem = r.problems.find((p) => p.id === 'health:health-memory');
  assert.deepStrictEqual(disk.fix, { label: 'Clear space', kind: 'clear-space' });
  assert.ok(!mem.fix);
});

test('a recovery entry in the not-safe list carries the words about the refused removal', () => {
  const { S } = makeEnv({ esc: ESC_APP });
  const html = S.csPanelHtml({ categories: [], notSafe: [{ path: '/t/.mm-clear-abcd', bytes: 5, recovery: true }] }, new Set());
  assert.ok(html.includes('kept aside after a refused removal; look before deleting by hand'));
});
