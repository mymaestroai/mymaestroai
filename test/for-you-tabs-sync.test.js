'use strict';
// The "for you" notice stays in step across two tabs of the same browser: a 'storage' event for this account's key
// reloads the entries (same validation as a page load) and repaints; every other key is ignored; never writes back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const mobJs = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');

function fn(src, name) {
  const m = new RegExp(`^[ \\t]*(?:async )?function ${name}\\(`, 'm').exec(src);
  assert.ok(m, `${name} exists`);
  let i = src.indexOf('{', src.indexOf(')', m.index)), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(m.index, i + 1);
}
function between(src, a, b) { return src.slice(src.indexOf(a), src.indexOf(b)); }

const e = (agent, label, kind) => ({ agent, label, kind: kind || 'reply', turnId: 't-' + agent, at: 1 });

// One harness per page. get()/set() reach the page's in-memory entries; painted records what each repaint showed.
function page(which) {
  const desktop = which === 'desktop';
  const src = desktop ? appJs : mobJs;
  const helpers = between(src, '// ── owner notices helpers (begin) ──', '// ── owner notices helpers (end) ──');
  const calls = [];
  const painted = [];
  const ctx = {
    localStorage: {
      getItem() { calls.push('getItem'); return null; },
      setItem() { calls.push('setItem'); },
      removeItem() { calls.push('removeItem'); },
    },
  };
  vm.createContext(ctx);
  const state = desktop
    ? 'let ownerNotices = []; let ownerNoticeKeyNow = ""; function ownerNoticePaint() { __painted(ownerNotices); }'
    : 'let forYouItems = []; let forYouKeyNow = ""; function forYouPaint() { __painted(forYouItems); }';
  ctx.__painted = (l) => painted.push(JSON.parse(JSON.stringify(l)));
  const name = desktop ? 'ownerNoticeOnStorage' : 'forYouOnStorage';
  vm.runInContext(`${helpers}\n${state}\n${fn(src, name)}\nthis.onStorage = ${name};`, ctx);
  return {
    painted, calls,
    setKey(k) { vm.runInContext(`${desktop ? 'ownerNoticeKeyNow' : 'forYouKeyNow'} = ${JSON.stringify(k)};`, ctx); },
    setList(l) { ctx.__l = l; vm.runInContext(`${desktop ? 'ownerNotices' : 'forYouItems'} = __l;`, ctx); },
    get() { return JSON.parse(JSON.stringify(vm.runInContext(desktop ? 'ownerNotices' : 'forYouItems', ctx))); },
    fire(ev) { ctx.onStorage(ev); },
  };
}

for (const which of ['desktop', 'phone']) {
  const KEY = 'hub-for-you:sam';
  const three = [e('hazel', 'Hazel'), e('birch', 'Birch'), e('cedar', 'Cedar')];
  const ready = () => { const p = page(which === 'phone' ? 'phone' : 'desktop'); p.setKey(KEY); p.setList(three); return p; };

  test(`${which}: a storage event for this account's key with a smaller list repaints with that list`, () => {
    const p = ready();
    p.fire({ key: KEY, newValue: JSON.stringify([e('hazel', 'Hazel')]) });
    assert.deepEqual(p.get().map((x) => x.agent), ['hazel']);
    assert.equal(p.painted.length, 1);
    assert.deepEqual(p.painted[0].map((x) => x.agent), ['hazel']);
  });

  test(`${which}: the new value is validated like a page load (junk dropped, bad json is empty)`, () => {
    const p = ready();
    p.fire({ key: KEY, newValue: JSON.stringify([e('hazel', 'Hazel'), { nope: 1 }, 7, null]) });
    assert.deepEqual(p.get().map((x) => x.agent), ['hazel']);
    p.fire({ key: KEY, newValue: '{not json' });
    assert.deepEqual(p.get(), []);
    p.fire({ key: KEY, newValue: JSON.stringify({ not: 'a list' }) });
    assert.deepEqual(p.get(), []);
  });

  test(`${which}: newValue null (the other tab dismissed or removed it) clears and repaints`, () => {
    const p = ready();
    p.fire({ key: KEY, newValue: null });
    assert.deepEqual(p.get(), []);
    assert.deepEqual(p.painted, [[]]);
  });

  test(`${which}: a new entry in another tab shows here`, () => {
    const p = ready();
    p.fire({ key: KEY, newValue: JSON.stringify([...three, e('fir', 'Fir', 'question')]) });
    assert.equal(p.get().length, 4);
    assert.equal(p.painted.length, 1);
  });

  test(`${which}: another account's key is ignored`, () => {
    const p = ready();
    p.fire({ key: 'hub-for-you:hazel', newValue: JSON.stringify([]) });
    p.fire({ key: 'hub-for-you:no-accounts', newValue: null });
    assert.equal(p.get().length, 3);
    assert.equal(p.painted.length, 0);
  });

  test(`${which}: a key that is not a for-you key is ignored`, () => {
    const p = ready();
    p.fire({ key: 'hub-theme', newValue: 'dark' });
    p.fire({ key: 'hub-for-you', newValue: null });
    p.fire({ key: KEY + 'x', newValue: null });
    assert.equal(p.get().length, 3);
    assert.equal(p.painted.length, 0);
  });

  test(`${which}: key null (localStorage.clear in another tab) clears and repaints`, () => {
    const p = ready();
    p.fire({ key: null, newValue: null });
    assert.deepEqual(p.get(), []);
    assert.deepEqual(p.painted, [[]]);
  });

  test(`${which}: nothing happens while no account is known yet`, () => {
    const p = page(which === 'phone' ? 'phone' : 'desktop');
    p.setList([e('hazel', 'Hazel')]);
    p.fire({ key: KEY, newValue: JSON.stringify([]) });
    p.fire({ key: 'hub-for-you:', newValue: null });
    p.fire({ key: null, newValue: null });
    assert.equal(p.get().length, 1, 'early entries are kept for the account to come');
    assert.equal(p.painted.length, 0);
  });

  test(`${which}: the listener never writes to storage (no echo loop)`, () => {
    const p = ready();
    p.fire({ key: KEY, newValue: JSON.stringify([e('hazel', 'Hazel')]) });
    p.fire({ key: KEY, newValue: null });
    p.fire({ key: null, newValue: null });
    p.fire({ key: 'other', newValue: 'x' });
    assert.ok(!p.calls.includes('setItem') && !p.calls.includes('removeItem'), `storage calls: ${p.calls}`);
    const src = fn(which === 'phone' ? mobJs : appJs, which === 'phone' ? 'forYouOnStorage' : 'ownerNoticeOnStorage');
    assert.doesNotMatch(src, /setItem|removeItem|Save\(|forYouSet\(/);
  });
}

test('desktop: one window storage listener, registered once, using the current account key', () => {
  assert.equal((appJs.match(/addEventListener\('storage', ownerNoticeOnStorage\)/g) || []).length, 1);
  assert.match(appJs, /window\.addEventListener\('storage', ownerNoticeOnStorage\)/);
  assert.match(fn(appJs, 'ownerNoticeOnStorage'), /ownerNoticeKeyNow/);
  assert.match(fn(appJs, 'ownerNoticeOnStorage'), /ownerNoticeParse\(/);
  assert.match(fn(appJs, 'ownerNoticeOnStorage'), /ownerNoticePaint\(\)/);
});

test('phone: one window storage listener, registered once, using the current account key', () => {
  assert.equal((mobJs.match(/addEventListener\('storage', forYouOnStorage\)/g) || []).length, 1);
  assert.match(mobJs, /window\.addEventListener\('storage', forYouOnStorage\)/);
  assert.match(fn(mobJs, 'forYouOnStorage'), /forYouKeyNow/);
  assert.match(fn(mobJs, 'forYouOnStorage'), /ownerNoticeParse\(/);
  assert.match(fn(mobJs, 'forYouOnStorage'), /forYouPaint\(\)/);
});
