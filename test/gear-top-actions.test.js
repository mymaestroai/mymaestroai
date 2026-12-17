'use strict';
// Restart and Update first under the gear: two entries at the very top of Settings (admins only), the same words on the desktop,
// the phone's Advanced frame and Simple (desktop and phone). The page is not run: functions are cut out of app.js / mobile.js
// and run against small stubs, and the markup is checked at source level.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js'), mob = read('mobile.js'), idx = read('index.html');
function fnSrc(src, head) {
  const at = src.indexOf(head);
  assert.ok(at >= 0, head);
  let i = src.indexOf('{', at), depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(at, i + 1);
}
const openSettingsSrc = fnSrc(app, 'async function openSettings() {');
const memberSrc = fnSrc(app, 'async function openMemberSettings() {');
const WALLET = 'Restarting locks the wallet; unlock it again afterwards.';

test('openSettings (admin) draws #st-top-actions right after the st-sub line, before the first st-section, with both buttons', () => {
  const sub = openSettingsSrc.indexOf('<p class="st-sub">');
  const top = openSettingsSrc.indexOf('id="st-top-actions"');
  const first = openSettingsSrc.indexOf('class="st-section"');
  assert.ok(sub > 0 && top > sub && first > top, 'order: st-sub, top actions, first section');
  assert.ok(!/class="st-section"[^>]*id="st-top-actions"|id="st-top-actions"[^>]*class="st-section"/.test(openSettingsSrc), 'not a section');
  assert.ok(/<div class="st-top-actions" id="st-top-actions">/.test(openSettingsSrc));
  assert.ok(/id="st-top-restart"[^>]*onclick="restartHub\(this\)">Restart your Maestro<\/button>/.test(openSettingsSrc));
  assert.ok(/id="st-top-update"[^>]*onclick="openGitSync\(\)">Check for updates<\/button>/.test(openSettingsSrc));
  // nothing but the blank line and the comment between the sentence and the block
  const between = openSettingsSrc.slice(sub, top);
  assert.ok(!between.includes('class="st-section"'), 'no section in between');
});

test('openMemberSettings has neither entry, and the admin block sits behind the admin check', () => {
  assert.ok(!memberSrc.includes('st-top-actions') && !memberSrc.includes('Restart your Maestro') && !memberSrc.includes('Check for updates'));
  assert.ok(openSettingsSrc.indexOf('if (!isHubAdmin()) return openMemberSettings();') < openSettingsSrc.indexOf('id="st-top-actions"'));
});

test('the block is outside the groups: the stylesheet has its rule and hides it on a phone group page', () => {
  assert.ok(/\.st-top-actions \{[^}]*flex-wrap: wrap/.test(idx));
  assert.ok(/\.st-top-btn \{[^}]*min-height: 36px/.test(idx));
  assert.ok(/#st-groups\[data-page="group"\]\) > \.st-top-actions \{ display: none/.test(idx));
  assert.ok(openSettingsSrc.includes("stTopUpdatePaint(document.getElementById('st-top-update'))"), 'painted once the dialog is drawn');
  // the phone's Advanced sheet and the settings-only frame run this same openSettings
  assert.ok(fnSrc(app, 'async function settingsOnlyStart() {').includes('await openSettings();'));
});

function labelFns(fetchImpl, start) {
  const src = fnSrc(app, 'function stTopUpdateLabel(s) {') + '\n' + fnSrc(app, 'async function stTopUpdatePaint(btn) {');
  return new Function('fetch', 'ucStart', `let ucLast = ucStart; ${src}; return { paint: stTopUpdatePaint, get uc() { return ucLast; } };`)(fetchImpl, start);
}
function fakeBtn() {
  const cls = new Set();
  return { textContent: 'Check for updates', isConnected: true, classList: { toggle: (c, on) => { on ? cls.add(c) : cls.delete(c); }, has: (c) => cls.has(c) }, querySelector: () => null };
}

test('stTopUpdatePaint: "Update available: 5.13.0" when one waits, "Check for updates" otherwise', async () => {
  const noFetch = async () => { throw new Error('must not be read'); };
  let b = fakeBtn();
  await labelFns(noFetch, { enabled: true, available: true, latestVersion: '5.13.0' }).paint(b);
  assert.strictEqual(b.textContent, 'Update available: 5.13.0');
  assert.ok(b.classList.has('st-top-ready'));
  b = fakeBtn();
  await labelFns(noFetch, { available: false }).paint(b);
  assert.strictEqual(b.textContent, 'Check for updates');
  assert.ok(!b.classList.has('st-top-ready'));
  b = fakeBtn();
  await labelFns(noFetch, { enabled: true, available: true }).paint(b);
  assert.strictEqual(b.textContent, 'Update available: new version');
});

test('stTopUpdatePaint reads /api/update-check once when there is no answer yet; a failure keeps "Check for updates"', async () => {
  const urls = [];
  const ok = labelFns(async (u, o) => { urls.push([u, o.credentials]); return { ok: true, json: async () => ({ enabled: true, available: true, latestVersion: '5.13.0' }) }; }, null);
  const b = fakeBtn();
  await ok.paint(b);
  assert.deepStrictEqual(urls, [['/api/update-check', 'same-origin']]);
  assert.strictEqual(b.textContent, 'Update available: 5.13.0');
  await ok.paint(fakeBtn());
  assert.strictEqual(urls.length, 1, 'the stored answer is reused');
  const bad = labelFns(async () => { throw new Error('offline'); }, null);
  const b2 = fakeBtn();
  await bad.paint(b2);
  assert.strictEqual(b2.textContent, 'Check for updates');
  const notOk = labelFns(async () => ({ ok: false }), null);
  const b3 = fakeBtn();
  await notOk.paint(b3);
  assert.strictEqual(b3.textContent, 'Check for updates');
});

test('stTopUpdatePaint writes into the <b> of a Simple row', async () => {
  const bold = { textContent: 'Check for updates' };
  const b = { ...fakeBtn(), querySelector: (s) => (s === 'b' ? bold : null) };
  await labelFns(async () => { throw new Error('x'); }, { enabled: true, available: true, latestVersion: '6.0.0' }).paint(b);
  assert.strictEqual(bold.textContent, 'Update available: 6.0.0');
});

async function runRestart({ arg, wallet, confirmAnswer = true }) {
  const src = fnSrc(app, 'async function walletIsSetUp() {') + '\n' + fnSrc(app, 'async function restartHub(btnArg) {');
  const seen = { confirms: [], classes: [], title: null, posted: false };
  const mk = () => ({ classList: { add: (c) => seen.classes.push(c), remove() {} }, title: '' });
  const detached = mk();
  const topBtn = arg || null;
  const f = new Function('fetch', 'confirmCard', 'document', 'postRestart', 'pollForRestart', 'restartFailed', 'AbortSignal', 'WALLET_RESTART_LINE', 'setTimeout', 'localStorage',
    `${src}; return restartHub;`);
  const restartHub = f(
    async (u) => {
      if (u === '/api/wallet/status') return { ok: true, json: async () => ({ keystore: { exists: wallet } }) };
      return { ok: true, json: async () => ({ bootId: 'b1' }) };
    },
    async (m, key, rec) => { assert.equal(key, 'restartNow'); assert.equal(rec, 'no'); seen.confirms.push(m); return confirmAnswer; },   // the page's in-page question (confirmCard), recommends Cancel
    { getElementById: () => null, createElement: () => detached },
    async () => { seen.posted = true; return { r: { ok: true }, d: { bootId: 'b1' } }; },
    () => {}, () => {}, { timeout: () => undefined }, WALLET, () => 0, {});
  await restartHub(topBtn);
  return { seen, detached };
}

test('restartHub marks the button it was given; without one it falls back as before', async () => {
  const mine = { nodeType: 1, classList: { add() {}, remove() {} }, title: '' };
  const marks = [];
  mine.classList.add = (c) => marks.push(c);
  const a = await runRestart({ arg: mine, wallet: false });
  assert.deepStrictEqual(marks, ['restarting']);
  assert.strictEqual(mine.title, 'Restarting...');
  assert.deepStrictEqual(a.seen.classes, [], 'the detached fallback is not used');
  const b = await runRestart({ arg: null, wallet: false });
  assert.deepStrictEqual(b.seen.classes, ['restarting']);
  const c = await runRestart({ arg: { nodeType: 9 }, wallet: false });   // an event or a non-element is not a button
  assert.deepStrictEqual(c.seen.classes, ['restarting']);
});

test('the Restart question names the wallet only when one is set up', async () => {
  const yes = await runRestart({ arg: null, wallet: true });
  assert.strictEqual(yes.seen.confirms.length, 1);
  assert.ok(yes.seen.confirms[0].startsWith('Restart My Maestro AI?'));
  assert.ok(yes.seen.confirms[0].endsWith('\n• ' + WALLET));
  const no = await runRestart({ arg: null, wallet: false });
  assert.ok(!no.seen.confirms[0].includes('wallet'));
  const declined = await runRestart({ arg: null, wallet: true, confirmAnswer: false });
  assert.strictEqual(declined.seen.posted, false, 'No sends nothing');
});

test('walletIsSetUp: unknown (a failed read, a refusal) counts as no wallet', async () => {
  const src = fnSrc(app, 'async function walletIsSetUp() {');
  const mk = (fetchImpl) => new Function('fetch', 'AbortSignal', `${src}; return walletIsSetUp;`)(fetchImpl, { timeout: () => undefined });
  assert.strictEqual(await mk(async () => { throw new Error('x'); })(), false);
  assert.strictEqual(await mk(async () => ({ ok: false }))(), false);
  assert.strictEqual(await mk(async () => ({ ok: true, json: async () => ({ keystore: { exists: false } }) }))(), false);
  assert.strictEqual(await mk(async () => ({ ok: true, json: async () => ({ keystore: { exists: true } }) }))(), true);
  assert.ok(app.includes("fetch('/api/wallet/status'") && /AbortSignal\.timeout\(2000\)/.test(src));
});

test('the Update dialog shows the wallet sentence beside Update & Restart, only for a wallet', () => {
  const src = fnSrc(app, 'async function openGitSync() {');
  assert.ok(src.includes('id="gs-wallet-hint"') && src.includes('WALLET_RESTART_LINE'));
  assert.ok(src.includes("typeof walletIsSetUp === 'function'") && src.includes('if (has && go'));
  assert.ok(app.includes("const WALLET_RESTART_LINE = '" + WALLET + "'"));
  const ph = fnSrc(mob, 'async function openUpdateSheet() {');
  assert.ok(ph.includes('upd-wallet-hint') && ph.includes('if (has && d.open'));
});

test('desktop Simple: the two rows only for an admin, the same words, restart and update through the existing flows', () => {
  const src = fnSrc(app, 'function openSimpleSettings() {');
  const html = src.slice(src.indexOf('overlay.innerHTML ='), src.indexOf("overlay.querySelector('.sm-name')"));
  const at = html.indexOf('id="sm-top-restart"');
  assert.ok(at > html.indexOf('class="sm-h"') && at < html.indexOf('id="sm-g-review"'), 'right after the title row, before the review block');
  const pre = html.slice(html.lastIndexOf('(me.isAdmin', at), at);
  assert.ok(/\(me\.isAdmin === true \?/.test(pre), 'admins only');
  assert.ok(html.includes('data-act="restart"><div><b>Restart your Maestro</b>'));
  assert.ok(html.includes('id="sm-top-update" data-act="update"><div><b>Check for updates</b>'));
  assert.ok(src.includes("a.dataset.act === 'restart' && me.isAdmin === true) { restartHub(a); return; }"));
  assert.ok(src.includes("a.dataset.act === 'update' && me.isAdmin === true) { simpleCloseSettings(); openGitSync(); return; }"));
  assert.ok(src.includes("stTopUpdatePaint(overlay.querySelector('#sm-top-update'))"));
});

test('phone Simple: the two rows only for an admin, restart through confirmRestart and update through openUpdateSheet', () => {
  const src = fnSrc(mob, 'function simpleSettingsOpen() {');
  const at = src.indexOf('id="ss-top-restart"');
  assert.ok(at > src.indexOf("'<h3>Settings</h3>'") && at < src.indexOf('id="ss-g-review"'));
  assert.ok(/hubMe\.isAdmin === true \? '<button[^']*id="ss-top-restart"/.test(src), 'admins only');
  assert.ok(src.includes('<b>Restart your Maestro</b>') && src.includes('<b>Check for updates</b>'));
  assert.ok(src.includes("$('ss-top-restart')?.addEventListener('click', () => { d.close(); confirmRestart(); });"));
  assert.ok(src.includes("$('ss-top-update')?.addEventListener('click', () => { d.close(); openUpdateSheet(); });"));
  assert.ok(src.includes("simpleUpdateLabelPaint($('ss-top-update'))"));
});

test('phone Simple label: "Update available: <version>" from the page\'s own update state, one read when it has none', async () => {
  const src = fnSrc(mob, 'function simpleUpdateLabelPaint(btn) {');
  const run = async (state, reads) => {
    const b = fakeBtn();
    const cell = { ucState: state };
    const f = new Function('cell', 'isAdmin', 'refreshUpdateCheck', `let ucState = cell.ucState; ${src}; return { paint: simpleUpdateLabelPaint, set: (s) => { ucState = s; } };`);
    const o = f(cell, () => true, async () => { reads.n++; o.set({ enabled: true, available: true, latestVersion: '5.13.0' }); });
    o.paint(b);
    await new Promise((r) => setTimeout(r, 5));
    return b;
  };
  const r1 = { n: 0 };
  assert.strictEqual((await run({ enabled: true, available: true, latestVersion: '5.13.0' }, r1)).textContent, 'Update available: 5.13.0');
  assert.strictEqual(r1.n, 0);
  const r2 = { n: 0 };
  assert.strictEqual((await run({ available: false }, r2)).textContent, 'Check for updates');
  const r3 = { n: 0 };
  assert.strictEqual((await run(null, r3)).textContent, 'Update available: 5.13.0');
  assert.strictEqual(r3.n, 1);
});

test('phone Restart question adds the wallet sentence only when a wallet is set up', async () => {
  const wsrc = fnSrc(mob, 'async function walletIsSetUp() {') + '\n' + fnSrc(mob, 'function restartWalletLine() {');
  const run = async (status, apiAnswer) => {
    const el = { textContent: 'Restart My Maestro AI? Saved chats.' };
    const f = new Function('walletStatusStart', 'api', '$', 'AbortSignal', `const WALLET_RESTART_LINE = ${JSON.stringify(WALLET)}; let walletStatus = walletStatusStart; ${wsrc}; return restartWalletLine;`);
    f(status, async () => apiAnswer, (id) => (id === 'restart-text' ? el : { open: true }), { timeout: () => undefined })();
    await new Promise((r) => setTimeout(r, 5));
    return el.textContent;
  };
  assert.ok((await run({ keystore: { exists: true } }, null)).endsWith(WALLET));
  assert.ok(!(await run({ keystore: { exists: false } }, null)).includes('wallet'));
  assert.ok((await run(null, { ok: true, json: async () => ({ keystore: { exists: true } }) })).endsWith(WALLET));
  assert.ok(!(await run(null, { ok: false })).includes('wallet'));
  assert.ok(fnSrc(mob, 'function confirmRestart() {').includes('restartWalletLine();'));
});

test('desktop: the row sticks to the top of the scrolling Settings dialog, above both panes; the phone group-page hide stays phone-only', () => {
  const rule = (sel) => { const at = idx.indexOf(sel); assert.ok(at >= 0, sel); return idx.slice(at, idx.indexOf('}', at) + 1); };
  const sticky = rule('html:not(.mm-settings-only) .st-modal > .st-top-actions {');
  assert.match(sticky, /position:\s*sticky/);
  assert.match(sticky, /top:\s*0/);
  assert.match(sticky, /background:\s*var\(--bg-card\)/);
  assert.match(sticky, /z-index:\s*\d+/);
  // the dialog is the scroll container (scrollIntoView of a section scrolled the row away): scrolled-to sections and the group list clear the row
  assert.match(rule('.st-modal {'), /overflow-y:\s*auto/);
  assert.match(rule('html:not(.mm-settings-only) .st-modal:has(.st-panes) { scroll-padding-top'), /scroll-padding-top:\s*60px/);
  assert.match(rule('html:not(.mm-settings-only) .st-modal:has(.st-panes) .st-glist {'), /top:\s*60px/);
  // the row is a direct child of the modal, ahead of the panes, so it is outside the panes' own flow
  assert.ok(openSettingsSrc.indexOf('id="st-top-actions"') < openSettingsSrc.indexOf('id="st-groups"') || !openSettingsSrc.includes('id="st-groups"'));
  // the only hide rule is keyed on data-page="group", which only the phone layout sets
  const hides = idx.split('\n').filter((l) => /st-top-actions/.test(l) && /display:\s*none/.test(l));
  assert.strictEqual(hides.length, 1);
  assert.ok(hides[0].includes('#st-groups[data-page="group"]'));
  assert.ok(!/data-page/.test(sticky));
});
