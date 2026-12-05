'use strict';
// Clear space routes (lib/system-health/routes.js): admin session only (checked live), a single-use token bound to the session and the
// exact ids, five minutes. A stub disk-space and a fake session: nothing on the real disk is read or removed.
const test = require('node:test');
const assert = require('node:assert');
const { handle, TOKEN_MS } = require('../lib/system-health/routes');

const ITEMS = [
  { id: 'aaaa', category: 'models-removed', path: '/x/models/.removed/a.gguf', bytes: 1000 },
  { id: 'bbbb', category: 'models-removed', path: '/x/models/.removed/b.gguf', bytes: 2000 },
  { id: 'cccc', category: 'temp', path: '/tmp/hub-old', bytes: 300 },
];
function stub() {
  const calls = { scan: 0, remove: [], emptyRemoved: [] };
  return {
    calls,
    scan() { calls.scan++; return { items: ITEMS.map((i) => ({ ...i })), categories: [], notSafe: [], totals: { safeBytes: 3300 } }; },
    remove(ids, by) { calls.remove.push({ ids, by }); return { removed: ids.map((id) => ({ id })), failed: [], freedBytes: 123 }; },
    emptyRemoved(by) { calls.emptyRemoved.push(by); return { removed: [], failed: [], freedBytes: 0 }; },
  };
}
let clock = 1e12;
function call(ds, method, pathname, body, over = {}) {
  return handle({
    method, pathname, admin: true, body, diskSpace: () => ds, liveAdmin: () => true, sessionId: 'sess-1', by: 'owner@example.com',
    now: () => clock, health: () => { throw new Error('not asked'); }, ...over,
  });
}
const P = '/api/system-health/disk-space';

test('a non-admin, a stale session, a missing session and a missing hook all get 403 and the module is not built', async () => {
  let built = 0;
  const ds = () => { built++; return stub(); };
  for (const over of [{ admin: false }, { admin: undefined }, { liveAdmin: () => false }, { liveAdmin: () => { throw new Error('x'); } }, { sessionId: null }, { sessionId: '' }, { diskSpace: undefined }]) {
    for (const [m, p, b] of [['GET', P, {}], ['POST', `${P}/preview`, { ids: ['aaaa'] }], ['POST', `${P}/remove`, { token: 't' }], ['POST', `${P}/empty-removed/preview`, {}], ['POST', `${P}/empty-removed/remove`, { token: 't' }]]) {
      const r = await call(null, m, p, b, { diskSpace: ds, ...over });
      assert.deepStrictEqual(r, { status: 403, body: { error: 'admin_only' } }, `${m} ${p} ${JSON.stringify(Object.keys(over))}`);
    }
  }
  assert.strictEqual(built, 0);
});

test('GET returns the scan; other methods and paths are not ours', async () => {
  const ds = stub();
  const r = await call(ds, 'GET', P);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.items.length, 3);
  assert.strictEqual(await call(ds, 'POST', P, {}), null);
  assert.strictEqual(await call(ds, 'GET', `${P}/preview`), null);
  assert.strictEqual(await call(ds, 'GET', `${P}/remove`), null);
});

test('preview then remove: the token shows ids, paths, sizes and the total; remove deletes exactly those ids as the signed-in person', async () => {
  const ds = stub();
  const pv = await call(ds, 'POST', `${P}/preview`, { ids: ['aaaa', 'cccc'] });
  assert.strictEqual(pv.status, 200);
  assert.deepStrictEqual(pv.body.items, [{ id: 'aaaa', path: ITEMS[0].path, bytes: 1000 }, { id: 'cccc', path: ITEMS[2].path, bytes: 300 }]);
  assert.strictEqual(pv.body.totalBytes, 1300);
  assert.match(pv.body.token, /^[0-9a-f]{48}$/);
  assert.strictEqual(ds.calls.remove.length, 0, 'preview removes nothing');
  const rm = await call(ds, 'POST', `${P}/remove`, { token: pv.body.token });
  assert.strictEqual(rm.status, 200);
  assert.deepStrictEqual(ds.calls.remove, [{ ids: ['aaaa', 'cccc'], by: 'owner@example.com' }]);
  assert.strictEqual(rm.body.freedBytes, 123);
});

test('an unknown id or a bad ids list is refused at preview with no token', async () => {
  const ds = stub();
  const r = await call(ds, 'POST', `${P}/preview`, { ids: ['aaaa', 'zzzz'] });
  assert.strictEqual(r.status, 400);
  assert.deepStrictEqual(r.body.ids, ['zzzz']);
  for (const b of [{}, { ids: [] }, { ids: 'aaaa' }, { ids: [1] }, null]) assert.strictEqual((await call(ds, 'POST', `${P}/preview`, b)).status, 400);
});

test('a token works once', async () => {
  const ds = stub();
  const { body } = await call(ds, 'POST', `${P}/preview`, { ids: ['bbbb'] });
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: body.token })).status, 200);
  const again = await call(ds, 'POST', `${P}/remove`, { token: body.token });
  assert.strictEqual(again.status, 403);
  assert.strictEqual(ds.calls.remove.length, 1);
});

test('a token for another session, other ids or the other kind is refused and removes nothing', async () => {
  const ds = stub();
  const { body } = await call(ds, 'POST', `${P}/preview`, { ids: ['aaaa'] });
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: body.token }, { sessionId: 'sess-2' })).status, 403, 'other session');
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: body.token, ids: ['bbbb'] })).status, 403, 'other ids');
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: body.token, ids: ['aaaa', 'bbbb'] })).status, 403, 'more ids');
  assert.strictEqual((await call(ds, 'POST', `${P}/empty-removed/remove`, { token: body.token })).status, 403, 'the other kind');
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: 'made-up' })).status, 403);
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, {})).status, 403);
  assert.strictEqual(ds.calls.remove.length, 0);
  // the right session and the same ids (in any order) still work: the refusals did not use it up
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: body.token, ids: ['aaaa'] })).status, 200);
});

test('an expired token is refused', async () => {
  const ds = stub();
  const { body } = await call(ds, 'POST', `${P}/preview`, { ids: ['aaaa'] });
  clock += TOKEN_MS + 1;
  const r = await call(ds, 'POST', `${P}/remove`, { token: body.token });
  assert.strictEqual(r.status, 403);
  assert.match(r.body.why, /expired/);
  assert.strictEqual(ds.calls.remove.length, 0);
});

test('empty-removed: preview lists only the set-aside files; remove deletes those ids only', async () => {
  const ds = stub();
  const pv = await call(ds, 'POST', `${P}/empty-removed/preview`, {});
  assert.deepStrictEqual(pv.body.items.map((i) => i.id), ['aaaa', 'bbbb']);
  assert.strictEqual(pv.body.totalBytes, 3000);
  assert.strictEqual((await call(ds, 'POST', `${P}/remove`, { token: pv.body.token })).status, 403, 'an empty-removed token is not a remove token');
  const rm = await call(ds, 'POST', `${P}/empty-removed/remove`, { token: pv.body.token });
  assert.strictEqual(rm.status, 200);
  assert.deepStrictEqual(ds.calls.remove, [{ ids: ['aaaa', 'bbbb'], by: 'owner@example.com' }]);
  assert.strictEqual(ds.calls.emptyRemoved.length, 0);
});

test('a module that throws gives 500 with plain words', async () => {
  const logs = [];
  const r = await call(null, 'GET', P, {}, { diskSpace: () => { throw new Error('boom'); }, log: (m) => logs.push(m) });
  assert.strictEqual(r.status, 500);
  assert.strictEqual(logs.length, 1);
});
