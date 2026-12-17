'use strict';
// lib/net/shares.js onChange(fn) -> unsubscribe: fn(linkId, { narrowed }) after saveLink, setShare, removeLink, dropShare, forgetAgent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
let SETTINGS = {};
require.cache[settingsPath] = {
  id: settingsPath, filename: settingsPath, loaded: true,
  exports: { getSetting: (k, d) => (k in SETTINGS ? SETTINGS[k] : d) },
};

const shares = require('../lib/net/shares.js');
require('../lib/net/accounts.js');
const removal = require('../lib/net/removal.js');

let AGENTS = [];
shares.setAgentsLoaderForTests(() => AGENTS);

let dir;
let EVENTS;   // listener calls and removal steps, in order
let unsub = null;
function fresh() {
  if (unsub) { unsub(); unsub = null; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-shares-onchange-'));
  shares.setDirForTests(dir);
  SETTINGS = {};
  AGENTS = [{ name: 'helper' }, { name: 'clerk' }];
  EVENTS = [];
  removal.clearForTests();
  removal.setLogForTests(() => {});
  removal.onRemove('step-1', (id) => { EVENTS.push(`step:${id}`); });
  removal.onRemove('link-share', (id) => { shares.dropShare(id); });
  unsub = shares.onChange((id, o) => { EVENTS.push([id, o]); });
}
test.after(() => { if (unsub) unsub(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* none */ } });

const LINK = { id: 'link-a-0001', name: 'Link A', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
const LINK_B = { id: 'link-b-0002', name: 'Link B', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
const SHARE = { agents: [{ agent: 'helper' }] };
const calls = () => EVENTS.filter((e) => Array.isArray(e));

test('saveLink: a new link is not narrowed, an existing one is', () => {
  fresh();
  shares.saveLink(LINK);
  assert.deepStrictEqual(calls(), [[LINK.id, { narrowed: false }]]);
  shares.saveLink({ ...LINK, name: 'Renamed' });
  assert.deepStrictEqual(calls(), [[LINK.id, { narrowed: false }], [LINK.id, { narrowed: true }]]);
});

test('saveLink that is refused notifies nothing', () => {
  fresh();
  assert.throws(() => shares.saveLink({ ...LINK, kind: 'nonsense' }));
  assert.throws(() => shares.saveLink(null));
  assert.deepStrictEqual(EVENTS, []);
});

test('setShare: the first share is not narrowed, a replacement is', () => {
  fresh();
  shares.saveLink(LINK);
  EVENTS.length = 0;
  shares.setShare(LINK.id, SHARE);
  assert.deepStrictEqual(calls(), [[LINK.id, { narrowed: false }]]);
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }, { agent: 'clerk' }] });
  assert.deepStrictEqual(calls(), [[LINK.id, { narrowed: false }], [LINK.id, { narrowed: true }]]);
});

test('setShare that is refused notifies nothing', () => {
  fresh();
  shares.saveLink(LINK);
  EVENTS.length = 0;
  assert.throws(() => shares.setShare(LINK.id, { agents: 'not a list' }));
  assert.throws(() => shares.setShare(LINK.id, null));
  assert.deepStrictEqual(EVENTS, []);
});

test('removeLink: narrowed, notified once for the link before the removal steps run; dropShare inside the steps notifies as well', async () => {
  fresh();
  shares.saveLink(LINK);
  shares.setShare(LINK.id, SHARE);
  EVENTS.length = 0;
  const r = await shares.removeLink(LINK.id);
  assert.strictEqual(r.removed, true);
  assert.deepStrictEqual(EVENTS[0], [LINK.id, { narrowed: true }], 'the first thing is the notice');
  const iStep = EVENTS.indexOf(`step:${LINK.id}`);
  assert.ok(iStep > 0, 'the steps ran after the notice');
  // the share is dropped by a step: that is a second, narrowing notice for the same link
  assert.ok(calls().length >= 2);
  assert.ok(calls().every(([id, o]) => id === LINK.id && o.narrowed === true));
});

test('removeLink of an unknown link notifies nothing', async () => {
  fresh();
  assert.deepStrictEqual(await shares.removeLink('link-none-01'), { removed: false, failed: [] });
  assert.deepStrictEqual(EVENTS, []);
});

test('dropShare: narrowed when a share was dropped; nothing when there was none', () => {
  fresh();
  shares.saveLink(LINK);
  assert.strictEqual(shares.dropShare(LINK.id), false);   // no shares file
  shares.setShare(LINK.id, SHARE);
  EVENTS.length = 0;
  assert.strictEqual(shares.dropShare('link-zzz-0009'), false);
  assert.deepStrictEqual(EVENTS, []);
  assert.strictEqual(shares.dropShare(LINK.id), true);
  assert.deepStrictEqual(calls(), [[LINK.id, { narrowed: true }]]);
  assert.strictEqual(shares.dropShare(LINK.id), false);
  assert.strictEqual(calls().length, 1);
});

test('forgetAgent: narrowed, once for each link whose share held the agent, and only for those', () => {
  fresh();
  shares.saveLink(LINK);
  shares.saveLink(LINK_B);
  const third = { ...LINK, id: 'link-c-0003', name: 'Link C' };
  shares.saveLink(third);
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }, { agent: 'clerk' }] });
  shares.setShare(LINK_B.id, { agents: [{ agent: 'clerk' }] });
  shares.setShare(third.id, { agents: [{ agent: 'helper' }] });
  EVENTS.length = 0;
  assert.strictEqual(shares.forgetAgent('helper'), true);
  const got = calls();
  assert.deepStrictEqual(got.map(([id]) => id).sort(), [LINK.id, third.id].sort(), 'the link without the agent is not named');
  assert.ok(got.every(([, o]) => o.narrowed === true));
  EVENTS.length = 0;
  assert.strictEqual(shares.forgetAgent('helper'), false);
  assert.strictEqual(shares.forgetAgent('never-shared'), false);
  assert.deepStrictEqual(EVENTS, []);
});

test('unsubscribe: a listener removed no longer hears anything; others still do; a non-function is harmless', () => {
  fresh();
  const other = [];
  const off2 = shares.onChange((id, o) => other.push([id, o]));
  const off3 = shares.onChange(null);
  assert.strictEqual(typeof off3, 'function');
  off3();
  shares.saveLink(LINK);
  assert.strictEqual(calls().length, 1);
  assert.strictEqual(other.length, 1);
  unsub(); unsub = null;
  unsub = () => {};
  shares.saveLink({ ...LINK, name: 'Again' });
  assert.strictEqual(calls().length, 1, 'the first listener is gone');
  assert.strictEqual(other.length, 2);
  off2();
  off2();   // twice is quiet
  shares.saveLink({ ...LINK, name: 'Third' });
  assert.strictEqual(other.length, 2);
});

test('the same function added twice is called once', () => {
  fresh();
  const seen = [];
  const fn = (id) => seen.push(id);
  const a = shares.onChange(fn);
  const b = shares.onChange(fn);
  shares.saveLink(LINK);
  assert.deepStrictEqual(seen, [LINK.id]);
  a(); b();
});

test('a throwing listener does not break the save, and later listeners still run', () => {
  fresh();
  const seen = [];
  const bad = shares.onChange(() => { throw new Error('listener broke'); });
  const good = shares.onChange((id) => seen.push(id));
  const rec = shares.saveLink(LINK);
  assert.strictEqual(rec.id, LINK.id);
  assert.strictEqual(shares.getLink(LINK.id).name, 'Link A', 'the save is on disk');
  assert.deepStrictEqual(seen, [LINK.id]);
  shares.setShare(LINK.id, SHARE);
  assert.deepStrictEqual(shares.sharesOf(LINK.id).agents.map((e) => e.agent), ['helper']);
  bad(); good();
});

test('a listener that unsubscribes itself while called does not skip the others', () => {
  fresh();
  const seen = [];
  let off;
  off = shares.onChange(() => { seen.push('self'); off(); });
  const other = shares.onChange(() => seen.push('other'));
  shares.saveLink(LINK);
  assert.deepStrictEqual(seen, ['self', 'other']);
  shares.saveLink({ ...LINK, name: 'Again' });
  assert.deepStrictEqual(seen, ['self', 'other', 'other']);
  other();
});
