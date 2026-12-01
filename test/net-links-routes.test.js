'use strict';
// The Links screen's routes (lib/net/links-routes.js), driven directly with fake req/res objects and a temp data folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
require.cache[settingsPath] = {
  id: settingsPath, filename: settingsPath, loaded: true,
  exports: { getSetting: (k, d) => d },
};

const shares = require('../lib/net/shares.js');
const routes = require('../lib/net/links-routes.js');

const AGENTS = [{ name: 'helper', display: 'Helper One' }, { name: 'clerk' }];
shares.setAgentsLoaderForTests(() => AGENTS);

let dir;
let ON = true;
let ADMIN = true;
function fresh() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-links-routes-'));
  shares.setDirForTests(dir);
  ON = true; ADMIN = true;
}
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); shares.setDirForTests(null); });

const KITCHEN = { id: 'lk-0123456789abcdef', name: 'Kitchen hub', kind: 'device', userId: '', role: 'dialer', state: 'active', created: 1000 };
const OFFICE = { id: 'lk-fedcba9876543210', name: 'Office Maestro', kind: 'install', userId: '', role: 'listener', state: 'paused', created: 2000 };

function call(method, pathname, extra = {}) {
  const out = { status: null, body: null };
  const res = {};
  const handled = routes.handle({ method }, res, {
    pathname, isAdminSession: () => ADMIN, readBody: async () => '', isOn: () => ON, agents: () => AGENTS,
    jsonResponse: (_r, code, data) => { out.status = code; out.body = data; },
    ...extra,
  });
  return { handled, ...out };
}

test('switch off: 404 for every path and method, even for an admin', () => {
  fresh();
  shares.saveLink(KITCHEN);
  ON = false;
  for (const p of ['/api/net/links', '/api/net/links/' + KITCHEN.id, '/api/net/links/' + KITCHEN.id + '/pause', '/api/net/links/x', '/api/net/links/' + KITCHEN.id + '/nope']) {
    for (const m of ['GET', 'POST', 'DELETE', 'PUT']) {
      const r = call(m, p);
      assert.strictEqual(r.handled, true);
      assert.strictEqual(r.status, 404, `${m} ${p}`);
      assert.deepStrictEqual(r.body, { error: 'not_found' });
    }
  }
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'active');
});

test('not an admin session: 403 and nothing changes', () => {
  fresh();
  shares.saveLink(KITCHEN);
  ADMIN = false;
  for (const [m, p] of [['GET', '/api/net/links'], ['GET', '/api/net/links/' + KITCHEN.id], ['POST', '/api/net/links/' + KITCHEN.id + '/pause'], ['POST', '/api/net/links/' + KITCHEN.id + '/remove']]) {
    const r = call(m, p);
    assert.strictEqual(r.status, 403, `${m} ${p}`);
    assert.deepStrictEqual(r.body, { error: 'Only a signed-in admin can do this.' });
  }
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'active');
});

test('a path not under /api/net/links is not handled', () => {
  fresh();
  for (const p of ['/api/net/pair', '/api/net/linksx', '/api/net', '/api/other', '/api/net/link/' + KITCHEN.id]) {
    const r = call('GET', p);
    assert.strictEqual(r.handled, false, p);
    assert.strictEqual(r.status, null);
  }
});

test('list: shape, newest first, removed links included, connection from net', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.saveLink(OFFICE);
  shares.saveLink({ ...KITCHEN, id: 'lk-1111111111111111', name: 'Old link', created: 500, state: 'removed' });
  const net = { connections: new Map([[KITCHEN.id, { openedAt: 5000, peerName: 'Kitchen box' }]]) };
  const r = call('GET', '/api/net/links', { net });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.deepStrictEqual(r.body.links.map((l) => l.name), ['Office Maestro', 'Kitchen hub', 'Old link']);
  assert.deepStrictEqual(r.body.links[1], {
    id: KITCHEN.id, name: 'Kitchen hub', kind: 'device', role: 'dialer', state: 'active', created: 1000,
    connected: true, connectedSince: 5000, peerName: 'Kitchen box', share: { agents: [] },
  });
  assert.deepStrictEqual(r.body.links[0], {
    id: OFFICE.id, name: 'Office Maestro', kind: 'install', role: 'listener', state: 'paused', created: 2000,
    connected: false, connectedSince: null, peerName: '', share: { agents: [] },
  });
  assert.strictEqual(r.body.links[2].state, 'removed');
  assert.ok(!('userId' in r.body.links[0]));
});

test('list with no links is empty', () => {
  fresh();
  assert.deepStrictEqual(call('GET', '/api/net/links').body, { ok: true, links: [] });
});

test('detail: share agents with display names, models, files, counts', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { agents: [{ agent: 'helper', level: 'look', knowledge: 'set' }, { agent: 'clerk' }], models: ['openai/gpt-x'], files: {} });
  const r = call('GET', '/api/net/links/' + KITCHEN.id);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.link.name, 'Kitchen hub');
  assert.deepStrictEqual(r.body.share.agents, [
    { agent: 'helper', display: 'Helper One', level: 'look', knowledge: 'set' },
    { agent: 'clerk', display: 'clerk', level: 'answer', knowledge: 'persona' },
  ]);
  assert.strictEqual(r.body.share.models, 1);
  assert.strictEqual(r.body.share.files, false);
  const zero = { total: 0, completed: 0, failed: 0, refused: 0 };
  assert.deepStrictEqual(r.body.counts, { day: zero, week: zero });
});

test('detail: a paused link still shows its share; no share is empty', () => {
  fresh();
  shares.saveLink(OFFICE);
  assert.deepStrictEqual(call('GET', '/api/net/links/' + OFFICE.id).body.share, { agents: [], models: 0, files: false });
  shares.setShare(OFFICE.id, { agents: [{ agent: 'helper' }] });
  assert.strictEqual(call('GET', '/api/net/links/' + OFFICE.id).body.share.agents.length, 1);
});

function writeAudit(id, lines) {
  const d = path.join(dir, 'links', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'audit.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
}

test('counts: periods and states, text fields ignored, bad lines skipped, no text returned', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const now = Date.now();
  const H = 3600 * 1000;
  writeAudit(KITCHEN.id, [
    { at: now - 1 * H, state: 'completed', text: 'SECRET request text', reply: 'SECRET reply' },
    { at: now - 2 * H, state: 'failed', error: 'SECRET error' },
    { at: now - 3 * H, state: 'refused' },
    { at: now - 4 * H, state: 'refused_busy' },
    { at: now - 5 * H, state: 'rejected' },
    { at: now - 6 * H, state: 'queued' },
    { at: now - 48 * H, state: 'completed' },
    { at: now - 100 * H, state: 'failed' },
    { at: now - 10 * 24 * H, state: 'completed' },
    'not json at all {{{',
    '[1,2,3]',
    '{"state":"completed"}',
    { at: 'garbage', state: 'completed' },
    '',
  ]);
  const r = call('GET', '/api/net/links/' + KITCHEN.id);
  assert.deepStrictEqual(r.body.counts, {
    day: { total: 6, completed: 1, failed: 1, refused: 3 },
    week: { total: 8, completed: 2, failed: 2, refused: 3 },
  });
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['counts', 'link', 'ok', 'share']);
});

test('pause: active -> paused; paused -> 409', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const r = call('POST', '/api/net/links/' + KITCHEN.id + '/pause');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.link.state, 'paused');
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'paused');
  assert.strictEqual(shares.getLink(KITCHEN.id).name, 'Kitchen hub');
  const again = call('POST', '/api/net/links/' + KITCHEN.id + '/pause');
  assert.strictEqual(again.status, 409);
  assert.deepStrictEqual(again.body, { error: 'Only a link that is in use can be paused.' });
});

test('pause: a link that is not active (pairing, flagged, removed) gives 409', () => {
  fresh();
  for (const [i, state] of ['pairing', 'flagged', 'removed', 'needs-confirm'].entries()) {
    shares.saveLink({ ...KITCHEN, id: 'lk-aaaaaaaaaaaa000' + i, state });
    assert.strictEqual(call('POST', '/api/net/links/lk-aaaaaaaaaaaa000' + i + '/pause').status, 409, state);
  }
});

test('resume: paused -> active; active -> 409', () => {
  fresh();
  shares.saveLink(OFFICE);
  const r = call('POST', '/api/net/links/' + OFFICE.id + '/resume');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.link.state, 'active');
  assert.strictEqual(shares.getLink(OFFICE.id).state, 'active');
  const again = call('POST', '/api/net/links/' + OFFICE.id + '/resume');
  assert.strictEqual(again.status, 409);
  assert.deepStrictEqual(again.body, { error: 'Only a paused link, or one stopped for safety, can be resumed.' });
});

test('resume: a link stopped for safety (flagged) can be resumed; a copied or restored one (needs-confirm) cannot', () => {
  fresh();
  shares.saveLink({ ...KITCHEN, id: 'lk-bbbbbbbbbbbb0001', state: 'flagged' });
  const r = call('POST', '/api/net/links/lk-bbbbbbbbbbbb0001/resume');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0001').state, 'active');
  shares.saveLink({ ...KITCHEN, id: 'lk-bbbbbbbbbbbb0002', state: 'needs-confirm' });
  assert.strictEqual(call('POST', '/api/net/links/lk-bbbbbbbbbbbb0002/resume').status, 409);
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0002').state, 'needs-confirm');
});

test('the list carries each link share as levels only (the list line "1 agent, answers only")', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const r = call('GET', '/api/net/links');
  const row = r.body.links.find((l) => l.id === KITCHEN.id);
  assert.ok(row && row.share && Array.isArray(row.share.agents));
  for (const a of row.share.agents) assert.deepStrictEqual(Object.keys(a), ['level']);
});

test('remove: goes through shares.removeLink; a link already removed gives 409', () => {
  fresh();
  shares.saveLink(KITCHEN);
  // a stand-in that behaves like ruling R17 (the state becomes "removed" at once), wrapped around the real store
  const calls = [];
  const wrapped = {
    ...shares,
    removeLink: (id) => { calls.push(id); const l = shares.getLink(id); shares.saveLink({ ...l, state: 'removed' }); return true; },
  };
  const r = call('POST', '/api/net/links/' + KITCHEN.id + '/remove', { shares: wrapped });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true });
  assert.deepStrictEqual(calls, [KITCHEN.id]);
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'removed');
  const again = call('POST', '/api/net/links/' + KITCHEN.id + '/remove', { shares: wrapped });
  assert.strictEqual(again.status, 409);
  assert.strictEqual(calls.length, 1);
  // removed links are still listed
  assert.strictEqual(call('GET', '/api/net/links').body.links[0].state, 'removed');
});

test('remove with the store as it is today: the link is gone, a second remove is 404', () => {
  fresh();
  shares.saveLink(KITCHEN);
  assert.strictEqual(call('POST', '/api/net/links/' + KITCHEN.id + '/remove').status, 200);
  assert.strictEqual(shares.getLink(KITCHEN.id), null);
  assert.strictEqual(call('POST', '/api/net/links/' + KITCHEN.id + '/remove').status, 404);
});

test('a store that throws gives 500 in plain words, not a stack', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const broken = { ...shares, saveLink: () => { throw new Error('disk path /secret/x'); } };
  const r = call('POST', '/api/net/links/' + KITCHEN.id + '/pause', { shares: broken });
  assert.strictEqual(r.status, 500);
  assert.ok(!JSON.stringify(r.body).includes('/secret'));
});

test('unknown id and bad id: 404', () => {
  fresh();
  shares.saveLink(KITCHEN);
  for (const id of ['lk-0000000000000000', 'ab', 'UPPER-CASE-ID', '..%2f..', 'a'.repeat(65), 'has space id', '..']) {
    for (const [m, suffix] of [['GET', ''], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/remove']]) {
      const r = call(m, '/api/net/links/' + id + suffix);
      assert.strictEqual(r.status, 404, `${m} ${id}${suffix}`);
      assert.deepStrictEqual(r.body, { error: 'not_found' });
    }
  }
  assert.strictEqual(call('GET', '/api/net/links/' + KITCHEN.id + '/pause').status, 404);
  assert.strictEqual(call('POST', '/api/net/links/' + KITCHEN.id + '/unknown').status, 404);
  assert.strictEqual(call('POST', '/api/net/links').status, 404);
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'active');
});

test('counts: one task is one request (its steps are not counted again); its outcome is its latest line; counted when it was asked', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const now = Date.now();
  writeAudit(KITCHEN.id, [
    { at: now - 3000, taskId: 't-1', state: 'submitted' }, { at: now - 2000, taskId: 't-1', state: 'working' }, { at: now - 1000, taskId: 't-1', state: 'completed' },
    { at: now - 5000, taskId: 't-2', state: 'submitted' }, { at: now - 4000, taskId: 't-2', state: 'failed' },
    { at: now - 8 * 86400000, taskId: 't-3', state: 'submitted' }, { at: now - 1000, taskId: 't-3', state: 'completed' },
  ]);
  const c = call('GET', '/api/net/links/' + KITCHEN.id, { now }).body.counts;
  assert.deepStrictEqual(c.day, { total: 2, completed: 1, failed: 1, refused: 0 });
  assert.deepStrictEqual(c.week, { total: 2, completed: 1, failed: 1, refused: 0 }, 'a task asked 8 days ago is outside the week');
});

test('pause closes the live connection and tells the connection core; resume tells it too; without the core the connection is not known (null)', () => {
  fresh();
  shares.saveLink(KITCHEN);
  let closed = null, applied = 0;
  const net = { connections: new Map([[KITCHEN.id, { openedAt: 1, close: (why) => { closed = why; } }]]), applySettings: () => { applied++; } };
  assert.strictEqual(call('POST', '/api/net/links/' + KITCHEN.id + '/pause', { net }).status, 200);
  assert.strictEqual(closed, 'paused');
  assert.strictEqual(applied, 1);
  assert.strictEqual(call('POST', '/api/net/links/' + KITCHEN.id + '/resume', { net }).status, 200);
  assert.strictEqual(applied, 2);
  const list = call('GET', '/api/net/links', { net: null }).body.links;
  assert.strictEqual(list[0].connected, null);
});
