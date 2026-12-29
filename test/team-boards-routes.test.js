'use strict';
// The owner's side of team boards (lib/boards-routes over lib/team-boards): admin only, each route, the warnings flow
// (save only after a second POST with confirm), refusals (rules 1 to 3), and boards_changed after every change.
// Runs in an isolated install: the boards live in a temp folder and nothing of the real data is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('boards-routes-');
const routes = require(path.join(ISO.lib, 'boards-routes.js'));
const tb = require(path.join(ISO.lib, 'team-boards.js'));
const { createHubEvents } = require(path.join(ISO.lib, 'hub-events.js'));
const REAL = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(REAL, f), 'utf8');

const AGENTS = [
  { name: 'Ada' }, { name: 'Bo' }, { name: 'Cy', isolated: true }, { name: 'Dee', owner: 'member-1' }, { name: 'Med' }, { name: 'Lin' }, { name: 'Tmp' },
];
function rig({ admin = true, on = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boards-r-'));
  const store = tb.createBoards({ dir, whoIs: (n) => (AGENTS.some((a) => a.name === n) ? { identity: 'box:' + n, pool: n === 'Dee' ? 'member-1' : null } : null) });
  const events = [];
  const ctx = routes.buildCtx({
    agents: AGENTS,
    isVirtual: (n) => n === 'Tmp', isLinked: (n) => n === 'Lin',
    isAdminId: (id) => id !== 'member-1',
    isolated: (a) => !!(a && a.isolated), teamFolderOf: (n) => (n === 'Med' ? 'medical' : null), keptOnBox: () => false,
  });
  const base = { store, lib: tb, ctx, isAdmin: () => admin, on: () => on, publish: (type, data) => events.push({ type, data }) };
  const call = (method, pathname, body, query) => routes.handle({ ...base, method, pathname, body: body || null, query: query || {} });
  return { store, events, call, base };
}
const types = (r) => r.events.map((e) => e.type);

test('every route refuses a non-admin, and an unknown path is not a boards path', async () => {
  const r = rig({ admin: false });
  for (const [m, p, b] of [['GET', '/api/boards'], ['GET', '/api/boards/tb-12345678/notes'], ['POST', '/api/boards', {}], ['POST', '/api/boards/tb-12345678/notes', {}],
    ['POST', '/api/boards/tb-12345678/members/remove', {}], ['POST', '/api/boards/tb-12345678/archive', {}], ['DELETE', '/api/boards/tb-12345678']]) {
    const x = await r.call(m, p, b);
    assert.deepEqual(x, { status: 403, body: { error: 'admin_only' } }, m + ' ' + p);
  }
  assert.equal(r.store.listAll().length, 0);
  assert.deepEqual(r.events, []);
  assert.equal(await routes.handle({ ...r.base, method: 'GET', pathname: '/api/tasks' }), null);
  assert.equal(routes.matches('/api/boards'), true);
  assert.equal(routes.matches('/api/boards/tb-1/notes'), true);
  assert.equal(routes.matches('/api/boardsx'), false);
});

test('GET /api/boards lists every board with the behaviour change state', async () => {
  const r = rig();
  r.store.create({ name: 'Plan', purpose: 'p', members: ['Ada'], createdBy: 'owner', owner: null });
  const x = await r.call('GET', '/api/boards');
  assert.equal(x.status, 200);
  assert.equal(x.body.on, true);
  assert.equal(x.body.boards.length, 1);
  assert.equal(x.body.boards[0].name, 'Plan');
  assert.equal(x.body.boards[0].noteCount, 0);
  const off = rig({ on: false });
  assert.equal((await off.call('GET', '/api/boards')).body.on, false);
});

test('POST /api/boards: the owner makes a board; the answer carries it; boards_changed is published', async () => {
  const r = rig();
  const x = await r.call('POST', '/api/boards', { name: '  Launch  ', purpose: 'Ship it', members: ['Ada', 'Bo', 'Ada'] });
  assert.equal(x.status, 200);
  assert.equal(x.body.saved, true);
  assert.equal(x.body.board.name, 'Launch');
  assert.deepEqual(x.body.board.members.sort(), ['Ada', 'Bo']);
  assert.equal(x.body.board.createdBy, 'owner');
  assert.equal(r.store.listAll().length, 1);
  assert.deepEqual(types(r), ['boards_changed']);
  assert.deepEqual(Object.keys(r.events[0].data), ['reason'], 'the event carries no names');
});

test('POST /api/boards: plain refusals for rules 1 to 3, nothing saved, no event', async () => {
  const r = rig();
  const cases = [
    [['Nobody'], /Nobody/], [['Tmp'], /Tmp/], [['Lin'], /Lin/],
    [['Cy'], /Keep this agent to itself/], [['Ada', 'Dee'], /another person|Dee/],
  ];
  for (const [members, re] of cases) {
    const x = await r.call('POST', '/api/boards', { name: 'X', purpose: '', members });
    assert.equal(x.status, 400, members.join());
    assert.match(x.body.error, re);
    assert.ok(Array.isArray(x.body.refused) && x.body.refused.length >= 1);
  }
  assert.equal(r.store.listAll().length, 0);
  assert.deepEqual(r.events, []);
  for (const bad of [{ name: '', members: ['Ada'] }, { name: 'x'.repeat(61), members: ['Ada'] }, { name: 'X', members: [] }, { name: 'X', members: 'Ada' }, { name: 'X', purpose: 'p'.repeat(301), members: ['Ada'] }]) {
    assert.equal((await r.call('POST', '/api/boards', bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(r.store.listAll().length, 0);
});

test('warnings flow: the first POST saves nothing and returns the warnings; a second POST with confirm saves', async () => {
  const r = rig();
  const body = { name: 'Mixed', purpose: '', members: ['Med', 'Ada'] };
  const first = await r.call('POST', '/api/boards', body);
  assert.equal(first.status, 200);
  assert.equal(first.body.saved, false);
  assert.ok(first.body.warnings.length >= 1);
  assert.match(first.body.warnings.join(' '), /Med's notes on this board can be read by Ada/);
  assert.equal(r.store.listAll().length, 0, 'nothing saved before the owner agrees');
  assert.deepEqual(r.events, []);
  const second = await r.call('POST', '/api/boards', { ...body, confirm: true });
  assert.equal(second.status, 200);
  assert.equal(second.body.saved, true);
  assert.deepEqual(second.body.warnings, first.body.warnings);
  assert.equal(r.store.listAll().length, 1);
  assert.deepEqual(types(r), ['boards_changed']);
  // confirm does not lift a refusal
  const refused = await r.call('POST', '/api/boards', { name: 'Z', members: ['Cy'], confirm: true });
  assert.equal(refused.status, 400);
  assert.equal(r.store.listAll().length, 1);
});

test('POST /api/boards while team boards are off is refused', async () => {
  const r = rig({ on: false });
  const x = await r.call('POST', '/api/boards', { name: 'X', members: ['Ada'] });
  assert.equal(x.status, 409);
  assert.match(x.body.error, /switched off/);
  assert.equal(r.store.listAll().length, 0);
});

test('notes: owner posts (author owner), reads oldest to newest with since and limit, refusals come back plain', async () => {
  const r = rig();
  const id = (await r.call('POST', '/api/boards', { name: 'N', members: ['Ada'] })).body.board.id;
  r.events.length = 0;
  for (const t of ['one', 'two', 'three']) {
    const x = await r.call('POST', `/api/boards/${id}/notes`, { title: t, body: 'body ' + t });
    assert.equal(x.status, 200);
    assert.equal(x.body.note.author, 'owner');
  }
  assert.deepEqual(types(r), ['boards_changed', 'boards_changed', 'boards_changed']);
  const all = await r.call('GET', `/api/boards/${id}/notes`);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.notes.map((n) => n.title), ['one', 'two', 'three']);
  assert.equal(all.body.board.id, id);
  const after = await r.call('GET', `/api/boards/${id}/notes`, null, new URLSearchParams('since=1&limit=1'));
  assert.deepEqual(after.body.notes.map((n) => n.title), ['two']);
  const empty = await r.call('POST', `/api/boards/${id}/notes`, { title: '', body: 'x' });
  assert.equal(empty.status, 400);
  assert.equal((await r.call('POST', `/api/boards/${id}/notes`, { title: 't', body: '   ' })).status, 400);
  const secret = await r.call('POST', `/api/boards/${id}/notes`, { title: 'key', body: '-----BEGIN PRIVATE KEY-----\nabcdef\n-----END PRIVATE KEY-----' });
  assert.equal(secret.status, 400);
  assert.match(secret.body.error, /password or key/);
  assert.equal((await r.call('GET', '/api/boards/tb-00000000/notes')).status, 404);
  assert.equal((await r.call('POST', '/api/boards/tb-00000000/notes', { title: 't', body: 'b' })).status, 404);
  assert.equal(types(r).length, 3, 'refused posts publish nothing');
});

test('members/remove, archive and delete each change the board and publish boards_changed', async () => {
  const r = rig();
  const id = (await r.call('POST', '/api/boards', { name: 'M', members: ['Ada', 'Bo'] })).body.board.id;
  r.events.length = 0;
  assert.equal((await r.call('POST', `/api/boards/${id}/members/remove`, {})).status, 400);
  const rm = await r.call('POST', `/api/boards/${id}/members/remove`, { agent: 'Bo' });
  assert.equal(rm.status, 200);
  assert.deepEqual(r.store.listAll()[0].members, ['Ada']);
  assert.equal((await r.call('POST', `/api/boards/${id}/members/remove`, { agent: 'Bo' })).status, 400, 'not a member any more');
  const ar = await r.call('POST', `/api/boards/${id}/archive`, {});
  assert.equal(ar.status, 200);
  assert.equal(r.store.listAll()[0].archived, true);
  const post = await r.call('POST', `/api/boards/${id}/notes`, { title: 't', body: 'b' });
  assert.equal(post.status, 400, 'an archived board takes no notes');
  const del = await r.call('DELETE', `/api/boards/${id}`);
  assert.equal(del.status, 200);
  assert.equal(r.store.listAll().length, 0);
  assert.deepEqual(types(r), ['boards_changed', 'boards_changed', 'boards_changed']);
  assert.equal((await r.call('DELETE', `/api/boards/${id}`)).status, 404);
  assert.equal((await r.call('POST', `/api/boards/${id}/archive`, {})).status, 404);
  assert.equal((await r.call('PATCH', `/api/boards/${id}`, {})).status, 405);
});

test('boards_changed on the real event bus reaches an admin page and not a member page', () => {
  const hub = createHubEvents();
  const frames = (out) => out.filter((s) => typeof s === 'string' && s.startsWith('id: ')).map((s) => JSON.parse(s.split('\ndata: ')[1]));
  const client = () => { const out = []; return { out, req: { headers: {}, url: '/api/events' }, res: { writableLength: 0, writeHead() {}, write(s) { out.push(s); return true; }, on() {}, destroy() {} } }; };
  const admin = client(), member = client();
  hub.subscribe(admin.req, admin.res, { isAdmin: true, filter: () => true, visibleAgent: () => true });
  hub.subscribe(member.req, member.res, { isAdmin: false, filter: () => true, visibleAgent: () => true });
  hub.publish('boards_changed', { reason: 'created' }, { keep: false });
  assert.deepEqual(frames(admin.out).map((f) => f.type), ['boards_changed']);
  assert.deepEqual(frames(member.out).map((f) => f.type), []);
});

test('server.js: the boards routes sit behind the live admin check (again after the body), publish through the hub bus and read the behaviour change', () => {
  const s = read('server.js');
  const i = s.indexOf("require('./lib/boards-routes').matches(pathname)");
  assert.ok(i > 0);
  const block = s.slice(i, i + 3600);
  assert.match(block, /liveAdminSession\(req\)/);
  assert.ok((block.match(/boardsAdmin\(\)/g) || []).length >= 3, 'asked before, after the body and by the handler');
  assert.match(block, /await readBody\(req\)/);
  assert.match(block, /isOn\('team-boards'\)/);
  assert.match(block, /events\.publish\(type, data, \{ keep: false \}\)/);
  assert.match(block, /return jsonResponse\(res, r\.status, r\.body\)/);
  assert.doesNotMatch(read('lib/hub-events.js'), /FOR_EVERYONE = new Set\([^)]*boards_changed/);
});
