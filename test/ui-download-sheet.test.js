'use strict';
// lib/ui-download-sheet.js: the sheet's words and steps (phone: proven in ui-mobile-file-downloads.test.js), and the full site:
// appMode (an installed app on a touch device), the document click listeners, open({ blob }), the viewer, the tablet words.
// The file is run in a vm with a small fake page: a document that keeps its listeners, dialogs that parse the ids out of their
// innerHTML, a window with a matchMedia, a navigator and a fetch.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-download-sheet.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const plain = (v) => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)));   // objects made inside the vm have another Object prototype

const UA = {
  ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  androidTablet: 'Mozilla/5.0 (Linux; Android 14; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  androidPhone: 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  chromeos: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
};
const DEVICES = {
  ipadApp: { ua: UA.ipad, touch: 5, standalone: true, coarse: true, screen: [820, 1180] },
  iphoneApp: { ua: UA.iphone, touch: 5, standalone: true, coarse: true, screen: [390, 844] },
  androidTabletApp: { ua: UA.androidTablet, touch: 5, standalone: true, coarse: true, screen: [800, 1280] },
  androidPhoneApp: { ua: UA.androidPhone, touch: 5, standalone: true, coarse: true, screen: [412, 915] },
  ipadTab: { ua: UA.ipad, touch: 5, standalone: false, coarse: true, screen: [820, 1180] },
  windowsTouchApp: { ua: UA.windows, touch: 10, standalone: true, coarse: false, screen: [1920, 1080] },
  chromeosTouchApp: { ua: UA.chromeos, touch: 10, standalone: true, coarse: false, screen: [1366, 768] },
  macApp: { ua: UA.mac, touch: 0, standalone: true, coarse: false, screen: [1728, 1117] },
};

// One fake page with the sheet's file loaded into it.
function makePage(dev, { share, canShare = true, install = true, installAttr = false, fetchImpl } = {}) {
  const dialogs = [], byId = {}, timers = [], alerts = [], opens = [], fetched = [], shares = [], capture = [], bubble = [];
  const kidOf = (id, text) => ({ id, textContent: text, className: '', disabled: false, hidden: false, on: {}, addEventListener(t, f) { this.on[t] = f; }, focus() {}, click() { if (this.on.click) this.on.click(); } });
  const makeEl = (tag) => {
    const el = { tag, id: '', open: false, attrs: {}, kids: {}, _html: '', oncancel: null, textContent: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      hasAttribute(k) { return k in this.attrs; },
      showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, remove() {}, appendChild() {},
      get innerHTML() { return this._html; },
      set innerHTML(h) { this._html = h; this.kids = {}; for (const m of String(h).matchAll(/<\w+[^>]*?\bid="([\w-]+)"[^>]*>([^<]*)/g)) this.kids[m[1]] = kidOf(m[1], m[2]); } };
    if (tag === 'dialog') dialogs.push(el);
    if (tag === 'a') { el.click = () => dispatch(el, {}); el.closest = (sel) => (sel === 'a[download]' ? (el.hasAttribute('download') || 'download' in el ? el : null) : sel === 'a[href]' ? el : null); el.getAttribute = (k) => (k === 'href' ? el.href : k === 'download' ? (el.download === undefined ? null : el.download) : null); el.hasAttribute = (k) => (k === 'download' ? el.download !== undefined : k === 'href'); }
    return el;
  };
  const doc = {
    currentScript: installAttr ? { hasAttribute: (n) => n === 'data-install' } : null,
    body: { appendChild(el) { if (el.id) byId[el.id] = el; } },
    head: { appendChild(el) { if (el.id) byId[el.id] = el; } },
    createElement: makeEl,
    getElementById(id) { if (byId[id]) return byId[id]; for (const d of dialogs) if (d.kids[id]) return d.kids[id]; return null; },
    addEventListener(type, fn, cap) { if (type === 'click') (cap ? capture : bubble).push(fn); },
  };
  const matches = { '(display-mode: standalone)': dev.standalone, '(display-mode: fullscreen)': !!dev.fullscreen, '(pointer: coarse)': dev.coarse };
  const win = {
    document: doc, location: { href: 'https://hub.example/', origin: 'https://hub.example' },
    screen: { width: dev.screen[0], height: dev.screen[1] },
    navigator: { userAgent: dev.ua, maxTouchPoints: dev.touch, ...(dev.navStandalone !== undefined ? { standalone: dev.navStandalone } : {}),
      ...(canShare ? { canShare: () => true, share: (a) => { shares.push(a); return share ? share(a) : Promise.resolve(); } } : {}) },
    matchMedia: (q) => { if (dev.mmThrows) throw new Error('no matchMedia'); return { matches: !!matches[q] }; },
    fetch: (u, o) => { fetched.push(u); return fetchImpl ? fetchImpl(u, o) : Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, body: null, blob: async () => new Blob(['hi'], { type: 'text/plain' }) }); },
    open: (...a) => opens.push(a),
  };
  win.top = dev.framed ? {} : win;
  const ctx = { window: win, document: doc, navigator: win.navigator, URL, File, Blob, AbortController, Promise, clearTimeout() {}, fetch: win.fetch, module: { exports: {} },
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; }, alert: (t) => alerts.push(t) };
  vm.runInNewContext(SRC, ctx);
  const api = ctx.module.exports;
  if (install) api.install(win);
  // a click: the capture listeners, then the bubble ones (the page's own handlers in between are not needed here)
  function dispatch(target, extra) {
    const e = { target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, button: 0, ...(extra || {}) };
    for (const f of capture) f(e);
    for (const f of bubble) f(e);
    return e;
  }
  return { win, api, doc, dialogs, byId, timers, alerts, opens, fetched, shares, capture, bubble, dispatch, makeEl,
    sheet: () => byId['dl-sheet'], view: () => byId['dl-view'], kid: (id) => doc.getElementById(id) };
}
// A link as the browser's DOM answers for it.
function link(attrs) {
  const a = { attrs: { ...attrs },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    hasAttribute(k) { return k in this.attrs; },
    closest(sel) { return sel === 'a[download]' ? (this.hasAttribute('download') ? this : null) : sel === 'a[href]' ? (this.hasAttribute('href') ? this : null) : null; } };
  return a;
}
const child = (a) => ({ closest: (sel) => a.closest(sel) });   // a click lands on something inside the link

// ── appMode ──
test('appMode: an installed app on a touch device without a mouse as its main pointer; the table', () => {
  const rows = [
    ['iPad (says Macintosh, 5 touch points) installed', DEVICES.ipadApp, { apple: true, device: 'tablet' }],
    ['iPad in a browser tab', DEVICES.ipadTab, null],
    ['iPhone installed', DEVICES.iphoneApp, { apple: true, device: 'phone' }],
    ['Android tablet installed, coarse pointer', DEVICES.androidTabletApp, { apple: false, device: 'tablet' }],
    ['Android phone installed', DEVICES.androidPhoneApp, { apple: false, device: 'phone' }],
    ['Windows touch laptop installed, fine main pointer', DEVICES.windowsTouchApp, null],
    ['ChromeOS touch laptop installed, fine main pointer', DEVICES.chromeosTouchApp, null],
    ['Mac without touch installed', DEVICES.macApp, null],
    ['framed page', { ...DEVICES.ipadApp, framed: true }, null],
    ['fullscreen display mode counts', { ...DEVICES.androidTabletApp, standalone: false, fullscreen: true }, { apple: false, device: 'tablet' }],
    ['navigator.standalone counts (iPad, no matchMedia answer for standalone)', { ...DEVICES.ipadTab, navStandalone: true }, { apple: true, device: 'tablet' }],
    ['matchMedia throws: no app mode from it', { ...DEVICES.androidTabletApp, mmThrows: true }, null],
    ['matchMedia throws, iPad with navigator.standalone', { ...DEVICES.ipadTab, mmThrows: true, navStandalone: true }, { apple: true, device: 'tablet' }],
    ['a screen exactly 600 wide is a tablet', { ...DEVICES.androidTabletApp, screen: [600, 960] }, { apple: false, device: 'tablet' }],
    ['a folded phone, short side 599, is a phone', { ...DEVICES.androidTabletApp, screen: [599, 900] }, { apple: false, device: 'phone' }],
    ['Android with no touch points', { ...DEVICES.androidTabletApp, touch: 0 }, null],
  ];
  for (const [name, dev, want] of rows) {
    const p = makePage(dev, { install: false });
    assert.deepStrictEqual(plain(p.api.appMode(p.win)), want, name);
  }
});

test('appMode: every read is guarded, and it is asked each time, never kept', () => {
  const p = makePage(DEVICES.androidTabletApp, { install: false });
  assert.strictEqual(p.api.appMode(null), null);
  assert.strictEqual(p.api.appMode({ get top() { throw new Error('cross-origin'); } }), null);
  const bare = { top: null, matchMedia: () => { throw new Error('x'); }, get navigator() { throw new Error('y'); }, get screen() { throw new Error('z'); } };
  bare.top = bare;
  assert.strictEqual(p.api.appMode(bare), null);
  // the same window answers differently after it folds open (a foldable)
  const win = p.win;
  assert.deepStrictEqual(plain(p.api.appMode(win)), { apple: false, device: 'tablet' });
  win.screen = { width: 360, height: 700 };
  assert.deepStrictEqual(plain(p.api.appMode(win)), { apple: false, device: 'phone' });
  win.matchMedia = () => ({ matches: false });
  assert.strictEqual(p.api.appMode(win), null);
});

// ── the listeners ──
const CLICKS = [
  ['a card\'s Download link (size and type on it)', { href: '/api/files/download?agent=bob&path=out%2Freport.pdf', download: 'report.pdf', 'data-size': '2048', 'data-mime': 'application/pdf' }, 'report.pdf', '2.0 KB'],
  ['the Files panel\'s appended link', { href: '/api/files/download?agent=bob&path=out%2Fdata.txt', download: 'data.txt', 'data-size': '12' }, 'data.txt', '12 B'],
  ['a backup link', { href: '/api/backups/get/abc123?once=1', download: 'my-backup.mmbak' }, 'my-backup.mmbak', ''],
  ['recordings: an empty download attribute takes the last path segment', { href: '/api/recordings/bob/all.zip', download: '' }, 'all.zip', ''],
  ['a reply link without a download attribute', { href: '/api/files/download?agent=bob&path=out%2Fnotes%20one.txt', target: '_blank' }, 'notes one.txt', ''],
  ['the comms csv link', { href: '/api/comms/audit.csv', target: '_blank' }, 'audit.csv', ''],
  ['an absolute address on this origin', { href: 'https://hub.example/api/files/download?path=a%2Fb.csv', download: 'b.csv' }, 'b.csv', ''],
];
test('app mode on an iPad: a link to a file under /api/ opens the sheet and the browser\'s own handling is prevented', () => {
  for (const [name, attrs, want, size] of CLICKS) {
    const p = makePage(DEVICES.ipadApp);
    const a = link(attrs);
    const e = p.dispatch(child(a));
    assert.strictEqual(e.defaultPrevented, true, `${name}: prevented`);
    assert.ok(p.sheet() && p.sheet().open, `${name}: the sheet is open`);
    assert.match(p.sheet().innerHTML, new RegExp(`<h3 id="dl-title">${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h3>`), `${name}: the file's name`);
    assert.match(p.sheet().innerHTML, new RegExp(`<div class="dl-size">${size}</div>`), `${name}: the size`);
    assert.strictEqual(p.fetched.length, 0, `${name}: nothing is read before Save or Share`);
    assert.deepStrictEqual(p.opens, [], `${name}: no window opened`);
  }
});

test('app mode: Save or Share reads the file with the app\'s own session, from the path (never the full address)', async () => {
  const p = makePage(DEVICES.ipadApp);
  p.dispatch(child(link({ href: 'https://hub.example/api/files/download?path=a%2Fb.csv', download: 'b.csv' })));
  p.kid('dl-share').click();
  await tick(); await tick();
  assert.deepStrictEqual(p.fetched, ['/api/files/download?path=a%2Fb.csv']);
  assert.strictEqual(p.shares.length, 1);
  assert.deepStrictEqual(Object.keys(p.shares[0]), ['files']);
  assert.strictEqual(p.shares[0].files[0].name, 'b.csv');
});

test('nothing is touched in a browser tab, on a computer\'s installed app, in a frame, or for links that are not files', () => {
  const files = CLICKS.map((c) => [c[0], c[1]]);
  for (const [dname, dev] of [['iPad in a browser tab', DEVICES.ipadTab], ['Windows touch laptop app', DEVICES.windowsTouchApp], ['ChromeOS touch laptop app', DEVICES.chromeosTouchApp], ['Mac app', DEVICES.macApp], ['framed iPad app', { ...DEVICES.ipadApp, framed: true }]]) {
    for (const [name, attrs] of files) {
      const p = makePage(dev);
      const e = p.dispatch(child(link(attrs)));
      assert.strictEqual(e.defaultPrevented, false, `${dname}: ${name}`);
      assert.strictEqual(p.dialogs.length, 0, `${dname}: ${name}: no dialog is created`);
      assert.strictEqual(p.byId['dl-sheet-style'], undefined, `${dname}: no style is added`);
    }
    const blob = makePage(dev);
    assert.strictEqual(blob.dispatch(child(link({ href: 'blob:https://hub.example/1', download: 'x.md' }))).defaultPrevented, false, `${dname}: blob`);
    assert.deepStrictEqual(blob.fetched, [], `${dname}: a blob link is not read`);
  }
  const others = [
    ['another origin, download', { href: 'https://example.org/api/files/a.zip', download: 'a.zip' }],
    ['another origin, plain', { href: 'https://example.org/page' }],
    ['a protocol-relative address', { href: '//example.org/api/x.zip', download: 'x.zip' }],
    ['a page of the app', { href: '/help', target: '_blank' }],
    ['a page with /api/ in its name only', { href: '/apiary/list.csv' }],
    ['a download that is not under /api/', { href: '/static/a.zip', download: 'a.zip' }],
    ['an anchor', { href: '#top' }],
  ];
  for (const [name, attrs] of others) {
    const p = makePage(DEVICES.ipadApp);
    assert.strictEqual(p.dispatch(child(link(attrs))).defaultPrevented, false, name);
    assert.strictEqual(p.dialogs.length, 0, `${name}: no dialog`);
  }
  const p = makePage(DEVICES.ipadApp);
  assert.strictEqual(p.dispatch({ closest: () => null }).defaultPrevented, false, 'a click on something that is not a link');
  assert.strictEqual(p.dispatch(null).defaultPrevented, false, 'a click with no target');
});

test('modified clicks (ctrl, meta, middle button) are not touched', () => {
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
    for (const attrs of [{ href: '/api/files/download?path=a.txt', download: 'a.txt' }, { href: '/api/comms/audit.csv' }]) {
      const p = makePage(DEVICES.ipadApp);
      assert.strictEqual(p.dispatch(child(link(attrs)), extra).defaultPrevented, false, JSON.stringify(extra));
      assert.strictEqual(p.dialogs.length, 0);
    }
  }
});

test('a click another handler already prevented is left alone by the plain-link listener', () => {
  const p = makePage(DEVICES.ipadApp);
  const a = link({ href: '/api/comms/audit.csv' });
  const e = { target: child(a), defaultPrevented: true, preventDefault() {}, button: 0 };
  for (const f of p.bubble) f(e);
  assert.strictEqual(p.dialogs.length, 0);
});

test('a blob link whose address is revoked right after the click: read at once, then the sheet has the File ready', async () => {
  const p = makePage(DEVICES.ipadApp, { fetchImpl: () => Promise.resolve({ blob: async () => new Blob(['# chat'], { type: 'text/markdown' }) }) });
  const a = link({ href: 'blob:https://hub.example/9d1', download: 'chat-bob.md' });
  const e = p.dispatch(child(a));
  assert.strictEqual(e.defaultPrevented, true);
  assert.deepStrictEqual(p.fetched, ['blob:https://hub.example/9d1'], 'fetch(href) is called inside the click, before any revoke');
  await tick(); await tick();
  assert.ok(p.sheet().open);
  assert.match(p.sheet().innerHTML, /<h3 id="dl-title">chat-bob\.md<\/h3>/);
  assert.strictEqual(p.api.dlState.file.name, 'chat-bob.md');
  assert.strictEqual(p.api.dlState.url, '');
  assert.match(p.sheet().innerHTML, /<div class="dl-size">6 B<\/div>/);
  // a blob that cannot be read: the refusal line, no sheet
  const bad = makePage(DEVICES.ipadApp, { fetchImpl: () => Promise.reject(new Error('revoked')) });
  assert.strictEqual(bad.dispatch(child(link({ href: 'blob:https://hub.example/gone', download: 'x.md' }))).defaultPrevented, true);
  await tick(); await tick();
  assert.deepStrictEqual(bad.alerts, ['That file cannot be downloaded']);
});

test('an iPad app that cannot share: Save says so and makes no link, which would take the only window', async () => {
  const p = makePage(DEVICES.ipadApp, { canShare: false });
  const made = [];
  const orig = p.doc.createElement;
  p.doc.createElement = (tag) => { if (tag === 'a') made.push(tag); return orig(tag); };
  p.api.open({ blob: new Blob(['hi']), name: 'out.txt', mime: 'text/plain' });
  p.kid('dl-go').click();
  await tick();
  assert.deepStrictEqual(made, []);
  assert.strictEqual(p.kid('dl-msg').textContent, "This app can't save this file here. Open your Maestro in Safari to download it.");
});
test('Save\'s own temporary link is not taken over again by the listener', async () => {
  const p = makePage(DEVICES.androidTabletApp, { canShare: false });
  // the fake link's click goes through the page's listeners, as a real one does
  const made = [];
  const orig = p.doc.createElement;
  p.doc.createElement = (tag) => { const el = orig(tag); if (tag === 'a') { el.click = () => { made.push(el); p.dispatch(el); }; } return el; };
  p.api.open({ blob: new Blob(['hi']), name: 'out.txt', mime: 'text/plain' });
  p.kid('dl-go').click();
  await tick();
  assert.strictEqual(made.length, 1, 'one temporary link');
  assert.strictEqual(made[0].download, 'out.txt');
  assert.match(made[0].href, /^blob:/);
  assert.strictEqual(p.dialogs.filter((d) => d.id === 'dl-sheet').length, 1);
  assert.strictEqual(p.kid('dl-msg').textContent, 'Saved. Look in the Downloads folder.');
  assert.ok(p.timers.some(([, ms]) => ms === 60000), 'the address is revoked after a minute');
});

test('pictures: on an iPad app a plain /api/ image or inline link opens the viewer; on an Android tablet it is left alone', () => {
  const img = { href: '/api/files/download?agent=bob&path=out%2Fphoto.png&inline=1', target: '_blank' };
  const pdf = { href: '/api/files/download?agent=bob&path=out%2Fdoc.pdf&inline=1', target: '_blank' };
  const named = { href: '/api/files/download?agent=bob&path=out%2Fshot.JPG', target: '_blank' };
  for (const attrs of [img, pdf, named]) {
    const p = makePage(DEVICES.ipadApp);
    assert.strictEqual(p.dispatch(child(link(attrs))).defaultPrevented, true);
    assert.ok(p.view() && p.view().open, 'the viewer');
    assert.strictEqual(p.byId['dl-sheet'], undefined, 'not the sheet');
    assert.deepStrictEqual(p.opens, []);
    const t = makePage(DEVICES.androidTabletApp);
    assert.strictEqual(t.dispatch(child(link(attrs))).defaultPrevented, false, 'a new tab there has its own Back');
    assert.strictEqual(t.dialogs.length, 0);
  }
  // an inline text file the viewer cannot show: the sheet
  const p = makePage(DEVICES.ipadApp);
  assert.strictEqual(p.dispatch(child(link({ href: '/api/files/download?path=out%2Fa.txt&inline=1' }))).defaultPrevented, true);
  assert.ok(p.sheet().open && !p.view());
});

// ── open({ blob }) ──
test('open({ blob }): no fetch; the first press of Share acts inside that very tap, with the file only', () => {
  const p = makePage(DEVICES.ipadApp);
  p.api.open({ blob: new Blob(['codes'], { type: 'text/plain' }), name: 'recovery.txt' });
  assert.ok(p.sheet().open);
  assert.strictEqual(p.api.dlState.file.name, 'recovery.txt');
  assert.strictEqual(p.api.dlState.size, 5);
  assert.match(p.sheet().innerHTML, /<div class="dl-size">5 B<\/div>/);
  assert.strictEqual(p.kid('dl-preview'), null, 'no preview of a file with no address');
  p.kid('dl-share').click();   // no await: the share call is already made
  assert.strictEqual(p.shares.length, 1, 'navigator.share was called inside the tap');
  assert.deepStrictEqual(Object.keys(p.shares[0]), ['files']);
  assert.strictEqual(p.shares[0].files.length, 1);
  assert.strictEqual(p.shares[0].files[0].name, 'recovery.txt');
  assert.strictEqual(p.shares[0].files[0].type, 'text/plain');
  assert.deepStrictEqual(p.fetched, []);
  // on an Apple device Save opens the share list too, again inside the tap
  const q = makePage(DEVICES.ipadApp);
  q.api.open({ blob: new Blob(['x']), name: 'a.md', mime: 'text/markdown; charset=utf-8' });
  assert.match(q.kid('dl-msg').textContent, /choose "Save to Files"/);
  q.kid('dl-go').click();
  assert.strictEqual(q.shares.length, 1);
  assert.strictEqual(q.shares[0].files[0].type, 'text/markdown', 'no MIME parameters');
});

test('open: a refused address, no dialog support or no file shows the toast line and opens nothing', () => {
  for (const o of [{ url: 'https://hub.example/api/files/x', name: 'x' }, { url: '/files/download?path=x', name: 'x' }, { url: '//evil.example/api/x', name: 'x' }, { url: '/api\\x', name: 'x' }, { name: 'x' }, null, { blob: 'not a blob', name: 'x' }]) {
    const p = makePage(DEVICES.ipadApp);
    p.api.open(o);
    assert.deepStrictEqual(p.alerts, ['That file cannot be downloaded'], JSON.stringify(o));
    assert.ok(!p.sheet() || !p.sheet().open);
  }
  for (const url of ['/api/files/download?path=a', '/api/tiger-team/archive/t1?download=1', '/api/recordings/b/all.zip']) {
    const p = makePage(DEVICES.ipadApp);
    p.api.open({ url, name: 'a.bin' });
    assert.ok(p.sheet().open, url);
    assert.deepStrictEqual(p.alerts, []);
  }
});

test('Close returns: the dialog closes, the state is empty, the page does not move', async () => {
  for (const how of ['button', 'cancel event']) {
    const p = makePage(DEVICES.ipadApp);
    p.api.open({ blob: new Blob(['x']), name: 'a.txt' });
    assert.ok(p.sheet().open && p.api.dlState.file);
    if (how === 'button') p.kid('dl-close').click();
    else { let prevented = false; p.sheet().oncancel({ preventDefault() { prevented = true; } }); assert.ok(prevented, 'the cancel event is taken over'); }
    assert.strictEqual(p.sheet().open, false, how);
    assert.strictEqual(p.api.dlState.file, null);
    assert.strictEqual(p.api.dlState.tap, '');
    assert.strictEqual(p.api.dlState.busy, false);
    assert.strictEqual(p.api.dlState.ctl, null);
    assert.strictEqual(p.win.location.href, 'https://hub.example/', 'no location change');
    assert.deepStrictEqual(p.opens, [], 'no window opened');
  }
  // a read in progress is stopped by Close
  let signal;
  const p = makePage(DEVICES.ipadApp, { fetchImpl: (u, o) => { signal = o.signal; return new Promise(() => {}); } });
  p.api.open({ url: '/api/files/download?path=a', name: 'a.txt' });
  p.kid('dl-go').click();
  await tick();
  assert.ok(signal && !signal.aborted);
  p.kid('dl-close').click();
  assert.ok(signal.aborted, 'closing stops the read');
});

test('the sheet can be opened again after Close, for another file', () => {
  const p = makePage(DEVICES.ipadApp);
  p.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  p.kid('dl-close').click();
  p.api.open({ blob: new Blob(['yy']), name: 'b.txt' });
  assert.ok(p.sheet().open);
  assert.match(p.sheet().innerHTML, /b\.txt/);
  assert.strictEqual(p.dialogs.filter((d) => d.id === 'dl-sheet').length, 1, 'one dialog, reused');
});

// ── the viewer ──
test('view(): only on an Apple device in app mode; the bar, the picture or the PDF, and Close', () => {
  const imgUrl = '/api/files/download?agent=bob&path=out%2Fphoto.png&inline=1';
  const pdfUrl = '/api/files/download?agent=bob&path=out%2Fdoc.pdf';
  for (const [name, dev, want] of [['iPad app', DEVICES.ipadApp, true], ['iPhone app', DEVICES.iphoneApp, true], ['Android tablet app', DEVICES.androidTabletApp, false], ['iPad browser tab', DEVICES.ipadTab, false], ['Windows touch app', DEVICES.windowsTouchApp, false], ['Mac app', DEVICES.macApp, false], ['framed iPad app', { ...DEVICES.ipadApp, framed: true }, false]]) {
    const p = makePage(dev);
    assert.strictEqual(p.api.view(imgUrl, 'photo.png'), want, name);
    assert.strictEqual(!!(p.view() && p.view().open), want, `${name}: dialog`);
  }
  // not installed by the page (the phone page): never
  const phonePage = makePage(DEVICES.iphoneApp, { install: false });
  assert.strictEqual(phonePage.api.view(imgUrl, 'photo.png'), false);
  // other origins, other kinds and other places are not shown
  const p = makePage(DEVICES.ipadApp);
  assert.strictEqual(p.api.view('https://example.org/api/files/a.png', 'a.png'), false);
  assert.strictEqual(p.api.view('/static/a.png', 'a.png'), false);
  assert.strictEqual(p.api.view('/api/files/download?path=a.txt', 'a.txt'), false);
  assert.strictEqual(p.view(), undefined);

  const img = makePage(DEVICES.ipadApp);
  assert.strictEqual(img.api.view(imgUrl, 'photo.png'), true);
  const v = img.view();
  assert.strictEqual(v.attrs['data-no-dirty'], '');
  assert.match(v.innerHTML, /<span class="dlv-name">photo\.png<\/span>/);
  assert.match(v.innerHTML, /id="dlv-save">Save or share<\/button>/);
  assert.match(v.innerHTML, /id="dlv-close">Close<\/button>/);
  assert.match(v.innerHTML, /<img id="dlv-img" alt="photo\.png" src="\/api\/files\/download\?agent=bob&amp;path=out%2Fphoto\.png&amp;inline=1">/);
  assert.doesNotMatch(v.innerHTML, /iframe|If you only see/);
  const css = img.byId['dl-sheet-style'].textContent;
  assert.match(css, /#dl-view \.dlv-bar \{[^}]*env\(safe-area-inset-top\)/, 'the bar respects the top safe area');
  assert.match(css, /#dl-view \.dlv-bar button \{ min-height: 44px;/);
  assert.match(css, /#dl-view img \{[^}]*object-fit: contain/);
  img.kid('dlv-close').click();
  assert.strictEqual(v.open, false);
  assert.strictEqual(v.innerHTML, '', 'the content is removed');
  assert.deepStrictEqual(img.opens, []);
  assert.strictEqual(img.win.location.href, 'https://hub.example/');

  const pdf = makePage(DEVICES.ipadApp);
  assert.strictEqual(pdf.api.view(pdfUrl, 'doc.pdf'), true);
  assert.match(pdf.view().innerHTML, /<iframe id="dlv-frame" title="doc\.pdf" src="\/api\/files\/download\?agent=bob&amp;path=out%2Fdoc\.pdf&amp;inline=1">/, 'the inline form of a files download address');
  assert.match(pdf.view().innerHTML, /<p class="dlv-note">If you only see the first page, use Save or share\.<\/p>/);
  pdf.view().oncancel({ preventDefault() {} });   // the dialog's own cancel event returns to the app
  assert.strictEqual(pdf.view().open, false);
  assert.strictEqual(pdf.view().innerHTML, '');
});

test('the viewer\'s Save or share closes it and opens the sheet for the same file', () => {
  const p = makePage(DEVICES.ipadApp);
  p.api.view('/api/files/download?agent=bob&path=out%2Fphoto.png&inline=1', 'photo.png');
  p.kid('dlv-save').click();
  assert.strictEqual(p.view().open, false);
  assert.ok(p.sheet().open);
  assert.match(p.sheet().innerHTML, /<h3 id="dl-title">photo\.png<\/h3>/);
  assert.strictEqual(p.api.dlState.url, '/api/files/download?agent=bob&path=out%2Fphoto.png', 'the download form, not the inline one');
});

test('the sheet\'s Preview uses the viewer first, and a new window only when the viewer says no', () => {
  const url = '/api/files/download?agent=bob&path=out%2Fphoto.png';
  const ipad = makePage(DEVICES.ipadApp);
  ipad.api.open({ url, name: 'photo.png' });
  assert.ok(ipad.kid('dl-preview'), 'Preview is offered for a picture');
  ipad.kid('dl-preview').click();
  assert.ok(ipad.view().open);
  assert.deepStrictEqual(ipad.opens, []);
  const tablet = makePage(DEVICES.androidTabletApp);
  tablet.api.open({ url, name: 'photo.png' });
  tablet.kid('dl-preview').click();
  assert.deepStrictEqual(tablet.opens, [[url + '&inline=1', '_blank', 'noopener']]);
  const phone = makePage(DEVICES.iphoneApp, { install: false });   // the phone page: init only, no listeners
  phone.api.init({ device: 'phone' });
  phone.api.open({ url, name: 'photo.png' });
  phone.kid('dl-preview').click();
  assert.deepStrictEqual(phone.opens, [[url + '&inline=1', '_blank', 'noopener']], 'the phone page keeps window.open');
  // Preview only for a download address of the files route
  const other = makePage(DEVICES.ipadApp);
  other.api.open({ url: '/api/comms/photo.png', name: 'photo.png' });
  assert.strictEqual(other.kid('dl-preview'), null);
  const svg = makePage(DEVICES.ipadApp);
  svg.api.open({ url: '/api/files/download?path=logo.svg', name: 'logo.svg' });
  assert.strictEqual(svg.kid('dl-preview'), null);
});

// ── words, dialog, CSS, folders ──
test('the device words: phone by default, tablet on a tablet; the same sentence otherwise', async () => {
  const phone = makePage(DEVICES.iphoneApp);
  phone.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(phone.kid('dl-go').textContent, 'Save to this phone');
  const tablet = makePage(DEVICES.ipadApp);
  tablet.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(tablet.kid('dl-go').textContent, 'Save to this tablet');
  assert.strictEqual(tablet.kid('dl-share').textContent, 'Share');
  const droid = makePage(DEVICES.androidTabletApp);
  droid.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(droid.kid('dl-go').textContent, 'Save to this tablet');
  // the page's own init decides when the page does not install the listeners
  const init = makePage(DEVICES.ipadApp, { install: false });
  init.api.init({ device: 'tablet' });
  init.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(init.kid('dl-go').textContent, 'Save to this tablet');
  const dflt = makePage(DEVICES.ipadApp, { install: false });
  dflt.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(dflt.kid('dl-go').textContent, 'Save to this phone', 'the default is exactly today\'s word');
  // a kind of file the device refuses to share
  const refuse = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
  const t = makePage(DEVICES.ipadApp, { share: refuse });
  t.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  t.kid('dl-share').click(); await tick(); await tick();
  t.kid('dl-share').click(); await tick(); await tick();
  assert.strictEqual(t.kid('dl-msg').textContent, "This tablet can't share this kind of file. You can save it instead.");
  const ph = makePage(DEVICES.iphoneApp, { share: refuse });
  ph.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  ph.kid('dl-share').click(); await tick(); await tick();
  ph.kid('dl-share').click(); await tick(); await tick();
  assert.strictEqual(ph.kid('dl-msg').textContent, "This phone can't share this kind of file. You can save it instead.");
  assert.strictEqual(ph.api.DL_CANT_SHARE, "This phone can't share this kind of file. You can save it instead.");
});

test('the page gets its own dialog and one style, in its own colours; mobile.html\'s dialog is used when it is there', () => {
  const p = makePage(DEVICES.ipadApp);
  p.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  p.api.open({ blob: new Blob(['y']), name: 'b.txt' });
  const sheets = p.dialogs.filter((d) => d.id === 'dl-sheet');
  assert.strictEqual(sheets.length, 1);
  assert.strictEqual(sheets[0].attrs['data-no-dirty'], '');
  assert.strictEqual(sheets[0].attrs.role, 'dialog');
  assert.strictEqual(sheets[0].attrs['aria-modal'], 'true');
  const css = p.byId['dl-sheet-style'].textContent;
  assert.match(css, /#dl-sheet \{[^}]*margin: auto;[^}]*max-width: 380px;/, 'centred, at most 380px');
  assert.match(css, /#dl-sheet \.dl-btns button \{ min-height: 44px;/, 'a finger-sized button');
  assert.match(css, /background: var\(--bg-card, #14171f\); color: var\(--text, #f3f4f6\)/, 'the page\'s variables, with fallbacks');
  assert.match(css, /var\(--accent-fill, var\(--accent, #2563eb\)\)/);
  assert.match(css, /color: var\(--on-accent, #fff\)/);
  assert.match(css, /#dl-sheet \.dl-msg\.err \{ color: var\(--error, #ff4c4c\); \}/);
  for (const m of css.matchAll(/var\(--[a-z-]+\)/g)) assert.fail(`a variable without a fallback: ${m[0]}`);
  assert.strictEqual(css.split('\n').filter((l) => l.startsWith('#dl-view')).length > 0, true);
  // a page that has its own dialog (mobile.html) gets no second one and no style
  const m = makePage(DEVICES.iphoneApp, { install: false });
  const own = m.makeEl('dialog'); own.id = 'dl-sheet'; m.byId['dl-sheet'] = own;
  m.api.open({ blob: new Blob(['x']), name: 'a.txt' });
  assert.strictEqual(m.dialogs.length, 1);
  assert.strictEqual(m.byId['dl-sheet-style'], undefined);
  assert.ok(own.open);
});

test('the sizes read the same as the phone page\'s humanSize, and the names are escaped', () => {
  const mobile = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
  const m = /^function humanSize\(n\) \{[\s\S]*?\n\}\n/m.exec(mobile);
  const ref = vm.runInNewContext(`(function(){ ${m[0]}\n return humanSize; })()`, {});
  for (const n of [1, 12, 1023, 1024, 1536, 10239, 10240, 5 * 1024 * 1024, 100 * 1024 * 1024, 3.7 * 1024 ** 3, 5 * 1024 ** 4, 9 * 1024 ** 5]) {
    const p = makePage(DEVICES.ipadApp);
    p.api.open({ url: '/api/files/download?path=a', name: 'a.txt', size: n });
    assert.match(p.sheet().innerHTML, new RegExp(`<div class="dl-size">${ref(n).replace('.', '\\.')}</div>`), String(n));
  }
  const p = makePage(DEVICES.ipadApp);
  p.api.open({ url: '/api/files/download?path=a', name: '"><img src=x onerror=1>.txt' });
  assert.doesNotMatch(p.sheet().innerHTML, /<img/);
  assert.match(p.sheet().innerHTML, /&quot;&gt;&lt;img/);
});

test('openZip: up to 100 MiB the sheet with "about N", bigger is blocked with the too-big line', () => {
  const url = '/api/files/zip?agent=bob&path=out%2Freports';
  const small = makePage(DEVICES.ipadApp);
  small.api.openZip({ url, folder: 'reports', bytes: 4096 });
  assert.match(small.sheet().innerHTML, /<h3 id="dl-title">reports\.zip<\/h3>/);
  assert.match(small.sheet().innerHTML, /<div class="dl-size">about 4\.0 KB<\/div>/);
  assert.strictEqual(small.api.dlState.url, url);
  assert.strictEqual(small.api.dlState.mime, 'application/zip');
  assert.strictEqual(small.api.dlState.blocked, '');
  const edge = makePage(DEVICES.ipadApp);
  edge.api.openZip({ url, folder: 'reports', bytes: 100 * 1024 * 1024 });
  assert.strictEqual(edge.api.dlState.blocked, '', 'exactly 100 MiB is allowed');
  const big = makePage(DEVICES.ipadApp);
  big.api.openZip({ url, folder: 'reports', bytes: 100 * 1024 * 1024 + 1 });
  assert.strictEqual(big.api.DL_ZIP_TOO_BIG, 'This folder is larger than 100 MB. Download it as a zip on a computer.');
  assert.strictEqual(big.api.dlState.blocked, big.api.DL_ZIP_TOO_BIG);
  assert.strictEqual(big.kid('dl-msg').textContent, big.api.DL_ZIP_TOO_BIG);
  assert.ok(big.kid('dl-go').disabled && big.kid('dl-share').disabled);
  assert.deepStrictEqual(big.opens, []);
});

test('a script tag with data-install installs the listeners by itself; without it only the API is there', () => {
  const on = makePage(DEVICES.ipadApp, { install: false, installAttr: true });
  assert.strictEqual(on.capture.length, 1);
  assert.strictEqual(on.bubble.length, 1);
  assert.strictEqual(typeof on.win.hubDownloadSheet.open, 'function');
  const off = makePage(DEVICES.ipadApp, { install: false });
  assert.strictEqual(off.capture.length + off.bubble.length, 0);
  assert.strictEqual(typeof off.win.hubDownloadSheet.openZip, 'function');
  const again = makePage(DEVICES.ipadApp, { install: false, installAttr: true });
  again.api.install(again.win);
  assert.strictEqual(again.capture.length, 1, 'installing twice adds nothing');
});

// ── the pages ──
test('the full-site pages load the sheet with data-install, mobile.html without; the alias serves the file', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const tag = '<script src="/ui-download-sheet.js" data-install></script>';
  for (const f of ['index.html', 'tiger-team.html', 'recordings.html', 'welcome.html']) assert.ok(read(f).includes(tag), f);
  assert.ok(read('index.html').indexOf(tag) < read('index.html').indexOf('<script src="app.js">'), 'before app.js');
  assert.ok(read('recordings.html').indexOf(tag) < read('recordings.html').indexOf('<script src="/recordings.js">'), 'before recordings.js');
  const mobile = read('mobile.html');
  assert.ok(mobile.includes('<script src="/ui-download-sheet.js"></script>') && !mobile.includes('/ui-download-sheet.js" data-install'));
  const r = require('../lib/static-files.js').resolve('/ui-download-sheet.js');
  assert.ok(r && r.endsWith('lib/ui-download-sheet.js') && fs.existsSync(r));
  assert.strictEqual(require('../lib/static-files.js').resolve('/lib/ui-download-sheet.js'), null, 'only the alias');
});

test('the explicit calls are all guarded, so nothing changes outside app mode', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const guard = /window\.hubDownloadSheet && hubDownloadSheet\.appMode\(window\)/;
  const app = read('app.js');
  assert.match(app, /if \(window\.hubDownloadSheet && hubDownloadSheet\.appMode\(window\)\) \{ filesStatus\(''\); hubDownloadSheet\.openZip\(\{ url, folder, bytes: Number\(data && data\.bytes\) \|\| 0 \}\); return; \}/);
  assert.match(app, /if \(window\.hubDownloadSheet && hubDownloadSheet\.appMode\(window\)\) \{ hubDownloadSheet\.open\(\{ blob, name: exportName, mime: 'text\/markdown' \}\); return; \}\n\s*const url = URL\.createObjectURL\(blob\);/, 'before any object URL is made');
  assert.match(read('tiger-team.html'), new RegExp(guard.source + '\\) \\{ hubDownloadSheet\\.open\\(\\{ url: link\\.getAttribute\\(\'href\'\\), name: link\\.download'));
  assert.match(read('welcome.html'), new RegExp(guard.source + '\\) \\{ hubDownloadSheet\\.open\\(\\{ blob, name: \'my-maestro-ai-recovery-codes\\.txt\''));
  // the rows the listener covers carry the size
  assert.match(app, /a\.setAttribute\('data-size', String\(Number\(e\.size\)\)\)/);
  assert.match(app, /class="fr-dl" href=.*?\$\{Number\(f\.size\) > 0 \? ` data-size="\$\{Number\(f\.size\)\}"` : ''\}>Download<\/a>/);
  const card = require('../lib/ui-file-card.js').cardHtml({ ok: true, name: 'a.pdf', path: 'out/a.pdf', size: 2048, mime: 'application/pdf', download: '/api/files/download?path=out%2Fa.pdf', kind: 'pdf' }, {});
  assert.match(card, /<a class="fc-download" href="[^"]*" download="a\.pdf" data-size="2048" data-mime="application\/pdf">Download<\/a>/);
});

test('nothing in the sheet file carries an emoji variation selector or a name of a person or an install', () => {
  assert.ok(!SRC.includes('\uFE0F'));
  assert.doesNotMatch(SRC, /\/home\/|\/Users\/|@[a-z0-9-]+\.[a-z]{2,}/i);
});
