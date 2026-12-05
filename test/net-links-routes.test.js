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
// the real removal steps (lib/net/accounts.js and others) read the install's accounts: these tests use stand-in steps instead
require('../lib/net/accounts.js');
const removal = require('../lib/net/removal.js');
function standInSteps() {
  removal.clearForTests();
  removal.setLogForTests(() => {});
  removal.onRemove('link-share', (id) => { shares.dropShare(id); });
}
standInSteps();

const AGENTS = [{ name: 'helper', display: 'Helper One' }, { name: 'clerk' }];
shares.setAgentsLoaderForTests(() => AGENTS);

let dir;
let ON = true;
let ADMIN = true;
function fresh() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-links-routes-'));
  shares.setDirForTests(dir);
  removal.setDirForTests(dir);
  ON = true; ADMIN = true;
}
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); shares.setDirForTests(null); removal.setDirForTests(null); });

const KITCHEN = { id: 'lk-0123456789abcdef', name: 'Kitchen hub', kind: 'device', userId: '', role: 'dialer', state: 'active', created: 1000 };
const OFFICE = { id: 'lk-fedcba9876543210', name: 'Office Maestro', kind: 'install', userId: '', role: 'listener', state: 'paused', created: 2000 };

// the POST actions answer once their work is done: wait for the answer
async function callAsync(method, pathname, extra = {}) {
  let out = { status: null, body: null };
  const done = new Promise((resolve) => {
    const r = call(method, pathname, { ...extra, jsonResponse: (_r, code, data) => { out = { status: code, body: data }; resolve(); } });
    if (!r.handled) resolve();
  });
  await done;
  return out;
}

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

test('list: shape, newest first, a removed link left out (owner ruling), connection from net', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.saveLink(OFFICE);
  shares.saveLink({ ...KITCHEN, id: 'lk-1111111111111111', name: 'Old link', created: 500, state: 'removed' });
  const net = { connections: new Map([[KITCHEN.id, { openedAt: 5000, peerName: 'Kitchen box' }]]) };
  const r = call('GET', '/api/net/links', { net });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.deepStrictEqual(r.body.links.map((l) => l.name), ['Office Maestro', 'Kitchen hub']);
  assert.strictEqual(r.body.cleanupPending, false);
  assert.deepStrictEqual(r.body.links[1], {
    id: KITCHEN.id, name: 'Kitchen hub', kind: 'device', role: 'dialer', state: 'active', created: 1000,
    connected: true, connectedSince: 5000, peerName: 'Kitchen box', lastConnected: null, share: { agents: [] }, theirs: [],
  });
  assert.deepStrictEqual(r.body.links[0], {
    id: OFFICE.id, name: 'Office Maestro', kind: 'install', role: 'listener', state: 'paused', created: 2000,
    connected: false, connectedSince: null, peerName: '', lastConnected: null, share: { agents: [] }, theirs: [],
  });
  assert.strictEqual(call('GET', '/api/net/links/lk-1111111111111111', { net }).status, 404, 'a removed link has no screen');
  assert.ok(!('userId' in r.body.links[0]));
});

test('list with no links is empty', () => {
  fresh();
  assert.deepStrictEqual(call('GET', '/api/net/links').body, { ok: true, links: [], cleanupPending: false });
});

test('detail: share agents with display names, models, files, counts', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { agents: [{ agent: 'helper', level: 'look', knowledge: 'set' }, { agent: 'clerk' }], models: ['local/gpt-x'], files: {} });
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
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['counts', 'link', 'localModels', 'modelDefaults', 'modelUse', 'models', 'ok', 'share', 'shareableModels', 'theirs']);
});

test('pause: active -> paused; paused -> 409', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const r = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/pause');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.link.state, 'paused');
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'paused');
  assert.strictEqual(shares.getLink(KITCHEN.id).name, 'Kitchen hub');
  const again = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/pause');
  assert.strictEqual(again.status, 409);
  assert.deepStrictEqual(again.body, { error: 'Only a link that is in use can be paused.' });
});

test('pause: a link that is not active (pairing, flagged, removed) gives 409', async () => {
  fresh();
  for (const [i, state] of ['pairing', 'flagged', 'removed', 'needs-confirm'].entries()) {
    shares.saveLink({ ...KITCHEN, id: 'lk-aaaaaaaaaaaa000' + i, state });
    assert.strictEqual((await callAsync('POST', '/api/net/links/lk-aaaaaaaaaaaa000' + i + '/pause')).status, 409, state);
  }
});

test('resume: paused -> active; active -> 409', async () => {
  fresh();
  shares.saveLink(OFFICE);
  const r = await callAsync('POST', '/api/net/links/' + OFFICE.id + '/resume');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.link.state, 'active');
  assert.strictEqual(shares.getLink(OFFICE.id).state, 'active');
  const again = await callAsync('POST', '/api/net/links/' + OFFICE.id + '/resume');
  assert.strictEqual(again.status, 409);
  assert.deepStrictEqual(again.body, { error: 'Only a paused link, or one stopped for safety, can be resumed.' });
});

test('resume: a link stopped for safety (flagged) asks for the account check; with it the link is active again; a copied or restored one (needs-confirm) is never resumed here', async () => {
  fresh();
  shares.saveLink({ ...KITCHEN, id: 'lk-bbbbbbbbbbbb0001', state: 'flagged' });
  const url = '/api/net/links/lk-bbbbbbbbbbbb0001/resume';
  const given = [];
  const stepUp = (user, b) => { given.push(b); return b.password === 'right' ? null : 'That password is not right.'; };
  const no = await callAsync('POST', url, { readBody: async () => JSON.stringify({ password: 'wrong', code: '' }), accountStepUp: stepUp });
  assert.deepStrictEqual([no.status, no.body], [403, { error: 'That password is not right.', stepUp: true }]);
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0001').state, 'flagged', 'nothing changed');
  const none = await callAsync('POST', url, { readBody: async () => '' });
  assert.strictEqual(none.status, 403, 'no account check offered: refused');
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0001').state, 'flagged');
  const ok = await callAsync('POST', url, { readBody: async () => JSON.stringify({ password: 'right', code: '123456' }), accountStepUp: stepUp });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(given[given.length - 1], { password: 'right', code: '123456' });
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0001').state, 'active');
  shares.saveLink({ ...KITCHEN, id: 'lk-bbbbbbbbbbbb0002', state: 'needs-confirm' });
  assert.strictEqual((await callAsync('POST', '/api/net/links/lk-bbbbbbbbbbbb0002/resume', { accountStepUp: stepUp, readBody: async () => '{"password":"right"}' })).status, 409);
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0002').state, 'needs-confirm');
});

test('resume of a flagged link: the admin session is checked again after the body is read (a session ended meanwhile gets nothing)', async () => {
  fresh();
  shares.saveLink({ ...KITCHEN, id: 'lk-bbbbbbbbbbbb0003', state: 'flagged' });
  let admin = true;
  const r = await callAsync('POST', '/api/net/links/lk-bbbbbbbbbbbb0003/resume', {
    isAdminSession: () => admin,
    readBody: async () => { admin = false; return '{"password":"right"}'; },
    accountStepUp: () => null,
  });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(shares.getLink('lk-bbbbbbbbbbbb0003').state, 'flagged');
});

test('the list carries each link share as agent, display name and level', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { agents: [{ agent: 'helper', level: 'look' }, { agent: 'clerk' }], models: [], files: {} });
  const r = call('GET', '/api/net/links');
  const row = r.body.links.find((l) => l.id === KITCHEN.id);
  assert.ok(row && row.share && Array.isArray(row.share.agents));
  for (const a of row.share.agents) assert.deepStrictEqual(Object.keys(a), ['agent', 'display', 'level']);
  assert.deepStrictEqual(row.share.agents, [
    { agent: 'helper', display: 'Helper One', level: 'look' },
    { agent: 'clerk', display: 'clerk', level: 'answer' },
  ]);
});

test('remove: waits for shares.removeLink (R17) and says how many clean-up steps failed; a link already removed gives 409', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const calls = [];
  let finished = false;
  const wrapped = {
    ...shares,
    removeLink: async (id) => { calls.push(id); const l = shares.getLink(id); shares.saveLink({ ...l, state: 'removed' }); await new Promise((r) => setTimeout(r, 20)); finished = true; return { removed: true, failed: ['files'] }; },
  };
  const r = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/remove', { shares: wrapped });
  assert.ok(finished, 'the answer came after the clean-up');
  assert.deepStrictEqual([r.status, r.body], [200, { ok: true, removed: true, failed: 1 }]);
  assert.deepStrictEqual(calls, [KITCHEN.id]);
  const again = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/remove', { shares: wrapped });
  assert.strictEqual(again.status, 409);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(call('GET', '/api/net/links').body.links, [], 'a removed link is not listed');
});

test('remove: a removal that rejects is a 500 in plain words, nothing unhandled', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const wrapped = { ...shares, removeLink: async () => { throw new Error('disk full at /secret/path'); } };
  const r = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/remove', { shares: wrapped });
  assert.deepStrictEqual([r.status, r.body], [500, { error: 'The link could not be removed.' }]);
});

test('remove with the real store: the link is marked removed at once, a second remove is 409', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const r = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/remove');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.removed, true);
  assert.strictEqual(shares.getLink(KITCHEN.id).state, 'removed');
  assert.strictEqual((await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/remove')).status, 409);
});

test('a store that throws gives 500 in plain words, not a stack', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const broken = { ...shares, saveLink: () => { throw new Error('disk path /secret/x'); } };
  const r = await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/pause', { shares: broken });
  assert.strictEqual(r.status, 500);
  assert.ok(!JSON.stringify(r.body).includes('/secret'));
});

test('unknown id and bad id: 404', async () => {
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
  assert.strictEqual((await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/unknown')).status, 404);
  assert.strictEqual((await callAsync('POST', '/api/net/links')).status, 404);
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

test('pause closes the live connection and tells the connection core; resume tells it too; without the core the connection is not known (null)', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  let closed = null, applied = 0;
  const net = { connections: new Map([[KITCHEN.id, { openedAt: 1, close: (why) => { closed = why; } }]]), applySettings: () => { applied++; } };
  assert.strictEqual((await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/pause', { net })).status, 200);
  assert.strictEqual(closed, 'paused');
  assert.strictEqual(applied, 1);
  assert.strictEqual((await callAsync('POST', '/api/net/links/' + KITCHEN.id + '/resume', { net })).status, 200);
  assert.strictEqual(applied, 2);
  const list = call('GET', '/api/net/links', { net: null }).body.links;
  assert.strictEqual(list[0].connected, null);
});

test('pause and resume with the real core shape: applySettings returns a promise, and a rejected one is never left unhandled', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'net', 'links-routes.js'), 'utf8');
  assert.match(src, /const p = net\.applySettings\(\); if \(p && typeof p\.catch === 'function'\) p\.catch\(\(\) => \{\}\);/);
});

test('list and one link: the name the other side gave at pairing and when it last connected, from the links file beside the store', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'net-links-routes-x-'));
  const nd = path.join(base, 'net');
  fs.mkdirSync(nd);
  shares.setDirForTests(nd); removal.setDirForTests(nd); ON = true; ADMIN = true;
  try {
    const L = require('../lib/net/links').createLinks({ dataDir: base, store: shares });
    const a = L.create({ name: 'Office Maestro', kind: 'install', role: 'listener', peerName: 'Office Maestro', state: 'active' });
    L.update(a.id, { lastConnectedAt: 4000 });
    const net = { connections: new Map() };
    const row = call('GET', '/api/net/links', { net }).body.links.find((l) => l.id === a.id);
    assert.strictEqual(row.peerName, 'Office Maestro');
    assert.strictEqual(row.lastConnected, 4000);
    assert.strictEqual(row.connected, false);
    const one = call('GET', '/api/net/links/' + a.id, { net }).body.link;
    assert.strictEqual(one.peerName, 'Office Maestro');
    assert.strictEqual(one.lastConnected, 4000);
    // a live connection's own name wins
    const live = { connections: new Map([[a.id, { openedAt: 5000, peerName: 'Office box' }]]) };
    assert.strictEqual(call('GET', '/api/net/links', { net: live }).body.links.find((l) => l.id === a.id).peerName, 'Office box');
    // an unreadable links file: the plain record, nothing lost
    fs.writeFileSync(path.join(nd, 'keys', 'links-extra.json'), '{not json');
    const plain = call('GET', '/api/net/links', { net }).body.links.find((l) => l.id === a.id);
    assert.strictEqual(plain.peerName, ''); assert.strictEqual(plain.lastConnected, null);
  } finally { fresh(); fs.rmSync(base, { recursive: true, force: true }); }
});

test('list: clean-up kept for a removed link says so (cleanupPending); none kept, or kept only for a listed link, or an unreadable file: false', () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.saveLink({ ...OFFICE, state: 'removed' });
  const file = path.join(require('../lib/net/removal').netDir(), 'removal-pending.json');
  assert.strictEqual(call('GET', '/api/net/links').body.cleanupPending, false, 'no file');
  fs.writeFileSync(file, JSON.stringify({ pending: [{ linkId: OFFICE.id, step: 'files' }] }));
  const r = call('GET', '/api/net/links').body;
  assert.strictEqual(r.cleanupPending, true);
  assert.deepStrictEqual(r.links.map((l) => l.id), [KITCHEN.id]);
  fs.writeFileSync(file, JSON.stringify({ pending: [] }));
  assert.strictEqual(call('GET', '/api/net/links').body.cleanupPending, false);
  fs.writeFileSync(file, JSON.stringify({ pending: [{ linkId: KITCHEN.id, step: 'files' }] }));
  assert.strictEqual(call('GET', '/api/net/links').body.cleanupPending, false, 'only for links no longer listed');
  fs.writeFileSync(file, '{not json');
  assert.strictEqual(call('GET', '/api/net/links').body.cleanupPending, false);
});

test('an ended-by-peer link stays listed and has its screen', () => {
  fresh();
  shares.saveLink({ ...OFFICE, state: 'ended-by-peer' });
  assert.deepStrictEqual(call('GET', '/api/net/links').body.links.map((l) => l.state), ['ended-by-peer']);
  assert.strictEqual(call('GET', '/api/net/links/' + OFFICE.id).status, 200);
});

test('list: each link carries what the other side shares (theirs), like the one-link route', () => {
  fresh();
  shares.saveLink(KITCHEN);
  const net = { messenger: () => ({ remoteRoster: (id) => (id === KITCHEN.id ? [{ display: 'Guide', state: 'idle' }] : []) }) };
  const r = call('GET', '/api/net/links', { net });
  assert.deepStrictEqual(r.body.links[0].theirs, [{ name: 'Guide', state: 'idle' }]);
  assert.deepStrictEqual(call('GET', '/api/net/links').body.links[0].theirs, []);
});

// ---- models on a link: GET carries them; POST .../share-models goes through the share tool (real tool, real stores in the temp folder) ----
const readBodyOf = (b) => async () => JSON.stringify(b);
const PW = 'pw-for-tests';
const stepUp = (_u, g) => (g && g.password === PW ? null : 'Enter your password.');
const postModels = (id, body, extra = {}) => callAsync('POST', '/api/net/links/' + id + '/share-models', { readBody: readBodyOf(body), accountStepUp: stepUp, personKey: () => 'owner', ...extra });
const logLines = () => { try { return fs.readFileSync(path.join(shares.netDir(), 'share-changes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const pick = (l) => ({ concurrent: l.concurrent, tokensPerDay: l.tokensPerDay, rpm: l.rpm });
const modelsOf = (id) => (shares.sharesOf(id, { anyState: true }) || {}).models || [];

test('one link: modelUse comes through the dep (today from the start of the local day, week from 7 days back); null when missing or failing', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const seen = [];
  const r = call('GET', '/api/net/links/' + KITCHEN.id, { now: 1800000000000, modelUse: (id, since) => { seen.push([id, since]); return { calls: seen.length, inputTokens: 1, outputTokens: 2, planUsd: 0, moneyUsd: 0 }; } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.modelUse, { today: { calls: 1, inputTokens: 1, outputTokens: 2, planUsd: 0, moneyUsd: 0 }, week: { calls: 2, inputTokens: 1, outputTokens: 2, planUsd: 0, moneyUsd: 0 } });
  const d = new Date(1800000000000); d.setHours(0, 0, 0, 0);
  assert.deepStrictEqual(seen, [[KITCHEN.id, d.getTime()], [KITCHEN.id, 1800000000000 - 7 * 86400000]]);
  assert.strictEqual(call('GET', '/api/net/links/' + KITCHEN.id, {}).body.modelUse, null);
  assert.strictEqual(call('GET', '/api/net/links/' + KITCHEN.id, { modelUse: () => { throw new Error('x'); } }).body.modelUse, null);
});

test('one link: models (with effective limits), localModels (shareable ones, no repeats, sorted) and modelDefaults', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/qwen3.8-27b', 'ollama/gemma-b'], modelLimits: { 'local/qwen3.8-27b': { concurrent: 2, rpm: 60 } } });
  const r = call('GET', '/api/net/links/' + KITCHEN.id, { localModels: () => ['ollama/gemma-b', 'local/qwen3.8-27b', 'linked/lk-abcdef/local/x', 'local/qwen3.8-27b', 42] });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.models, [
    { id: 'local/qwen3.8-27b', display: 'qwen3.8-27b', limits: { concurrent: 2, tokensPerDay: 2000000, rpm: 60 } },
    { id: 'ollama/gemma-b', display: 'gemma-b', limits: { concurrent: 1, tokensPerDay: 2000000, rpm: 30 } },
  ]);
  assert.deepStrictEqual(r.body.localModels, [{ id: 'local/qwen3.8-27b', display: 'qwen3.8-27b', kind: 'local', available: true }, { id: 'ollama/gemma-b', display: 'gemma-b', kind: 'local', available: true }]);
  assert.deepStrictEqual(r.body.shareableModels, r.body.localModels, 'the same list under its new name');
  assert.deepStrictEqual(r.body.modelDefaults, { concurrent: 1, tokensPerDay: 2000000, rpm: 30 });
  assert.strictEqual(r.body.share.models, 2, 'the existing count stays');
  // a model list that is fetched (a promise), or that fails, still answers
  const p = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: async () => ['local/m-1'] });
  assert.deepStrictEqual(p.body.localModels, [{ id: 'local/m-1', display: 'm-1', kind: 'local', available: true }]);
  const bad = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: async () => { throw new Error('down'); } });
  assert.deepStrictEqual(bad.body.localModels, []);
  assert.deepStrictEqual(call('GET', '/api/net/links/' + KITCHEN.id).body.models.length, 2, 'no localModels dep: empty list, still 200');
});

const stubBox = (ok) => { const b = { calls: 0, available: async () => { b.calls++; return ok; } }; return b; };
test('one link: any model this computer runs is listed with its plain name and kind; a ChatGPT subscription one is available only when the sealed box is (one box check for the list)', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const list = () => ['codex-cli/gpt-6', 'codex-cli/gpt-6-mini', 'claude-sdk/claude-opus-5-5', 'openai/gpt-6.2', 'local/m-1', 'linked/lk-abcdef/local/x'];
  const yes = stubBox(true);
  const r = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: list, codexBox: yes });
  assert.deepStrictEqual(r.body.shareableModels, [
    { id: 'claude-sdk/claude-opus-5-5', display: 'Opus 5.5', kind: 'subscription', available: true },
    { id: 'codex-cli/gpt-6', display: 'gpt-6', kind: 'subscription', available: true },
    { id: 'codex-cli/gpt-6-mini', display: 'gpt-6-mini', kind: 'subscription', available: true },
    { id: 'local/m-1', display: 'm-1', kind: 'local', available: true },
    { id: 'openai/gpt-6.2', display: 'gpt-6.2', kind: 'api', available: true },
  ]);
  assert.deepStrictEqual(r.body.localModels, r.body.shareableModels);
  assert.strictEqual(yes.calls, 1, 'one check, not one per model');
  const no = stubBox(false);
  const r2 = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: list, codexBox: no });
  const cx = r2.body.shareableModels.filter((m) => m.id.startsWith('codex-cli/'));
  assert.strictEqual(cx.length, 2);
  for (const m of cx) { assert.strictEqual(m.available, false); assert.strictEqual(m.why, 'ChatGPT models can be shared once this computer has finished setting up their safe box'); }
  assert.ok(r2.body.shareableModels.filter((m) => !m.id.startsWith('codex-cli/')).every((m) => m.available === true));
  assert.strictEqual(no.calls, 1);
  const none = stubBox(true);
  await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: () => ['local/m-1'], codexBox: none });
  assert.strictEqual(none.calls, 0, 'no ChatGPT model listed: the box is not asked');
});
test('local models: a local model that cannot load keeps its own why; a ChatGPT model with the box missing carries the safe-box sentence', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const list = () => ['codex-cli/gpt-6', 'local/broken-1'];
  const modelAvailability = (ids) => new Map(ids.map((i) => [i, i === 'local/broken-1' ? { available: false, why: 'its model file is missing: broken.gguf' } : { available: true }]));
  const r = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: list, modelAvailability, codexBox: stubBox(false) });
  const cx = r.body.localModels.find((m) => m.id === 'codex-cli/gpt-6');
  assert.strictEqual(cx.available, false);
  assert.strictEqual(cx.why, 'ChatGPT models can be shared once this computer has finished setting up their safe box');
  const loc = r.body.localModels.find((m) => m.id === 'local/broken-1');
  assert.strictEqual(loc.available, false);
  assert.strictEqual(loc.why, 'its model file is missing: broken.gguf', 'a local model keeps its own why');
});
test('share-models: adding a ChatGPT subscription model with the sealed box missing is refused with 400 and CODEX_BOX_MISSING; nothing is stored, the tool never runs', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  let ran = 0;
  const shareTool = () => ({ run: async () => { ran++; return 'x'; } });
  const r = await postModels(KITCHEN.id, { models: { add: ['codex-cli/gpt-6'] } }, { shareTool, codexBox: stubBox(false) });
  assert.strictEqual(ran, 0); assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error, shares.CODEX_BOX_MISSING);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), []);
  assert.strictEqual(logLines().length, 0);
});
test('share-models: with the sealed box available a ChatGPT subscription model goes through to the normal confirm card', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const r = await postModels(KITCHEN.id, { models: { add: ['codex-cli/gpt-6'] } }, { codexBox: stubBox(true) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.needsConfirm, true);
  assert.ok(r.body.card.rows.length > 0);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), [], 'the card alone changes nothing');
});
test('share-models: removing a shared ChatGPT subscription model never needs the sealed box', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['codex-cli/gpt-6', 'local/m-1'] });
  const box = stubBox(false);
  const r = await postModels(KITCHEN.id, { models: { remove: ['codex-cli/gpt-6'] } }, { codexBox: box });
  assert.strictEqual(r.status, 200); assert.match(r.body.text, /^Applied/);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/m-1']);
  assert.strictEqual(box.calls, 0);
});

test('share-models: widening without expect shows the card and changes nothing; the right expect alone (no password) applies it through the tool', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const body = { models: { add: ['local/m-1'] } };
  const first = await postModels(KITCHEN.id, body);
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.body.needsConfirm, true);
  assert.strictEqual(typeof first.body.expect, 'string');
  assert.match(first.body.expect, /^[0-9a-f]{32}\.[0-9a-f]{16}$/, 'card hash . share hash');
  assert.strictEqual(first.body.card.stepUp, false, 'one Confirm, no account check');
  assert.ok(first.body.card.title && Array.isArray(first.body.card.rows) && first.body.card.rows.length > 0);
  assert.deepStrictEqual(Object.keys(first.body.card).sort(), ['rows', 'stepUp', 'title']);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), []);
  assert.strictEqual(logLines().length, 0);
  // a wrong expect: the card again, nothing applied
  const wrong = await postModels(KITCHEN.id, { ...body, expect: 'f'.repeat(32) + '.' + first.body.expect.split('.')[1], password: PW });
  assert.strictEqual(wrong.body.needsConfirm, true);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), []);
  // the right expect alone: applied by the tool (setShare, a share-changes record, the page event)
  const events = [];
  const ok = await postModels(KITCHEN.id, { ...body, expect: first.body.expect }, { onShareDone: (r) => events.push(r) });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.ok, true);
  assert.match(ok.body.text, /^Applied/);
  assert.ok(!ok.body.text.includes('The owner was notified'), 'the owner made this change on the screen, so the answer does not say the owner was notified: ' + ok.body.text);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/m-1']);
  const log = logLines();
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].action, 'propose');
  assert.strictEqual(log[0].link, KITCHEN.id);
  assert.strictEqual(log[0].person, 'owner');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].linkId, KITCHEN.id);
  // the same change again: nothing to change
  const same = await postModels(KITCHEN.id, body);
  assert.strictEqual(same.status, 200);
  assert.strictEqual(same.body.same, true);
  assert.strictEqual(same.body.ok, true);
});

test('share-models: the share changed between the card and the confirm -> 409 stale, nothing applied', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  const first = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] } });
  shares.setShare(KITCHEN.id, { models: ['local/m-2'], limits: { rpm: 3 } });   // changed elsewhere meanwhile: the card's rows (link limits) differ
  const again = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] }, expect: first.body.expect });
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.body.stale, true);
  assert.strictEqual(again.body.error, 'The share changed since you reviewed it. Review the change again.');
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/m-2']);
  assert.strictEqual(logLines().length, 0);
});

test('share-models: raising a limit needs the card alone; removing a model and lowering a limit apply at once', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/m-1', 'local/m-2'], modelLimits: { 'local/m-1': { concurrent: 2 } } });
  const raise = await postModels(KITCHEN.id, { models: { limits: { 'local/m-1': { concurrent: 4 } } } });
  assert.strictEqual(raise.body.needsConfirm, true);
  assert.strictEqual(raise.body.card.stepUp, false);
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').concurrent, 2);
  const raised = await postModels(KITCHEN.id, { models: { limits: { 'local/m-1': { concurrent: 4 } } }, expect: raise.body.expect });
  assert.strictEqual(raised.status, 200); assert.strictEqual(raised.body.ok, true);
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').concurrent, 4);
  shares.setShare(KITCHEN.id, { models: ['local/m-1', 'local/m-2'], modelLimits: { 'local/m-1': { concurrent: 2 } } });
  const lower = await postModels(KITCHEN.id, { models: { limits: { 'local/m-1': { concurrent: 1 } } } });
  assert.strictEqual(lower.status, 200);
  assert.match(lower.body.text, /^Applied/);
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').concurrent, 1);
  const rm = await postModels(KITCHEN.id, { models: { remove: ['local/m-2'] } });
  assert.strictEqual(rm.status, 200);
  assert.strictEqual(rm.body.ok, true);
  assert.match(rm.body.text, /Applied at once/);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/m-1']);
  assert.strictEqual(logLines().length, 3);
  assert.strictEqual(logLines()[1].action, 'narrow');
});

test('share-models: a limits-only change (all three numbers, no add) for a shared model: card with the new limits, confirm applies, lowering applies at once, stale -> 409, not shared -> refused', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/m-1'], modelLimits: { 'local/m-1': { concurrent: 2, tokensPerDay: 50000, rpm: 20 } } });
  const body = { models: { limits: { 'local/m-1': { concurrent: 3, tokensPerDay: 80000, rpm: 40 } } } };
  const first = await postModels(KITCHEN.id, body);
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.body.needsConfirm, true);
  assert.strictEqual(first.body.card.stepUp, false, 'no password');
  const text = JSON.stringify(first.body.card.rows);
  assert.ok(text.includes('3 at a time') && text.includes('80,000 tokens a day') && text.includes('40'), text);
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').rpm, 20, 'nothing applied by the card');
  // the share changes elsewhere: the old confirm is stale
  shares.setShare(KITCHEN.id, { models: ['local/m-1'], modelLimits: { 'local/m-1': { concurrent: 2, tokensPerDay: 50000, rpm: 21 } } });
  const stale = await postModels(KITCHEN.id, { ...body, expect: first.body.expect });
  assert.strictEqual(stale.status, 409); assert.strictEqual(stale.body.stale, true);
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').rpm, 21);
  const card2 = await postModels(KITCHEN.id, body);
  const done = await postModels(KITCHEN.id, { ...body, expect: card2.body.expect });
  assert.strictEqual(done.status, 200); assert.strictEqual(done.body.ok, true);
  assert.deepStrictEqual(pick(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1')), { concurrent: 3, tokensPerDay: 80000, rpm: 40 });
  // lowering: applied at once, no card
  const low = await postModels(KITCHEN.id, { models: { limits: { 'local/m-1': { concurrent: 1, tokensPerDay: 5000, rpm: 5 } } } });
  assert.strictEqual(low.status, 200); assert.match(low.body.text, /^Applied/);
  assert.deepStrictEqual(pick(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1')), { concurrent: 1, tokensPerDay: 5000, rpm: 5 });
  // a model that is not shared: plain refusal, nothing stored
  const no = await postModels(KITCHEN.id, { models: { limits: { 'local/m-9': { concurrent: 2, tokensPerDay: 5000, rpm: 5 } } } });
  assert.strictEqual(no.status, 400);
  assert.match(no.body.error, /only for a model that is shared/);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/m-1']);
});

test('share-models: not an admin, a changed session, a bad body and tool errors', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  ADMIN = false;
  const no = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] } });
  assert.strictEqual(no.status, 403);
  ADMIN = true;
  const gone = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] } }, { sessionLive: () => false });
  assert.strictEqual(gone.status, 403);
  assert.deepStrictEqual(modelsOf(KITCHEN.id), []);
  ON = true;
  const off = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] } }, { isOn: () => false });
  assert.strictEqual(off.status, 404);
  const nobody = await postModels(KITCHEN.id, { nothing: 1 });
  assert.strictEqual(nobody.status, 400);
  // a model that is not this computer's own: the tool refuses; so does a removal of one that is not shared, and a bad limit
  for (const models of [{ add: ['linked/lk-abcdef/local/x'] }, { remove: ['local/never-shared'] }, { add: ['local/m-1'], limits: { 'local/m-1': { concurrent: 0 } } }, { limits: { 'local/not-shared': { rpm: 5 } } }]) {
    const bad = await postModels(KITCHEN.id, { models });
    assert.strictEqual(bad.status, 400, JSON.stringify(models));
    assert.ok(bad.body.error && !bad.body.needsConfirm);
  }
  assert.deepStrictEqual(modelsOf(KITCHEN.id), []);
  const unknown = await callAsync('POST', '/api/net/links/lk-ffffffffffffffff/share-models', { readBody: readBodyOf({ models: {} }) });
  assert.strictEqual(unknown.status, 404);
  const wrongMethod = call('GET', '/api/net/links/' + KITCHEN.id + '/share-models');
  assert.strictEqual(wrongMethod.status, 404);
});

test('share-models: a paused link answers the tool\'s own rules; the passed share tool and personKey are used', async () => {
  fresh();
  shares.saveLink({ ...OFFICE, state: 'removed' });
  assert.strictEqual((await postModels(OFFICE.id, { models: { add: ['local/m-1'] } })).status, 404);
  shares.saveLink(KITCHEN);
  let seen = null;
  const fake = { run: async (args, ctx) => { seen = { args, ctx }; return 'Applied: x.'; } };
  const r = await postModels(KITCHEN.id, { models: { add: ['local/m-1'] } }, { shareTool: () => fake, personKey: () => 'sam' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(seen.args, { action: 'propose', link: KITCHEN.id, models: { add: ['local/m-1'] }, reason: 'Changed on the Links screen' });
  assert.strictEqual(seen.ctx.personKey, 'sam');
  assert.strictEqual(seen.ctx.stillOffered(), true);
});

test('share-models: a raise reviewed, then the share changed another way: the confirm is 409 stale and the tool does not run', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/m-1'], modelLimits: { 'local/m-1': { concurrent: 2 } } });
  const body = { models: { limits: { 'local/m-1': { concurrent: 4 } } } };
  const first = await postModels(KITCHEN.id, body);
  assert.strictEqual(first.body.needsConfirm, true);
  shares.setShare(KITCHEN.id, { models: ['local/m-1'], modelLimits: { 'local/m-1': { concurrent: 8 } } });   // set higher another way
  let ran = 0; const real = require('../lib/net/share-tool').createShareTool({ shares });
  const r = await postModels(KITCHEN.id, { ...body, expect: first.body.expect }, { shareTool: () => ({ run: (...a) => { ran++; return real.run(...a); } }) });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.stale, true);
  assert.strictEqual(ran, 0, 'the tool did not run');
  assert.strictEqual(shares.modelLimitsFor(shares.sharesOf(KITCHEN.id), 'local/m-1').concurrent, 8);
  assert.strictEqual(logLines().length, 0);
  // an expect with no share part is stale too
  const old = await postModels(KITCHEN.id, { ...body, expect: first.body.expect.split('.')[0] });
  assert.strictEqual(old.status, 409);
});

test('one link: the model list awaited, then the session is revoked -> 403 with no models; the net switched off -> 404', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/m-1'] });
  for (const [what, status] of [['admin', 403], ['live', 403], ['off', 404]]) {
    let live = true; let admin = true; let on = true; let release;
    const held = new Promise((r) => { release = r; });
    const p = callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: () => held, isAdminSession: () => admin, sessionLive: () => live, isOn: () => on });
    if (what === 'admin') admin = false; else if (what === 'live') live = false; else on = false;
    release(['local/m-1']);
    const r = await p;
    assert.strictEqual(r.status, status, what);
    assert.ok(!('models' in r.body) && !('localModels' in r.body), what + ': no details');
  }
  // still live: answers as before
  const ok = await callAsync('GET', '/api/net/links/' + KITCHEN.id, { localModels: async () => ['local/m-1'], sessionLive: () => true });
  assert.strictEqual(ok.status, 200);
});

test('model availability: GET marks a model that cannot load; adding it is refused (400, nothing run); removing still works; a failing check offers all', async () => {
  fresh();
  shares.saveLink(KITCHEN);
  shares.setShare(KITCHEN.id, { models: ['local/dead-1'] });
  const modelAvailability = (ids) => new Map(ids.map((i) => [i, i === 'local/dead-1' ? { available: false, why: 'its model file is missing: dead.gguf' } : { available: true }]));
  const g = call('GET', '/api/net/links/' + KITCHEN.id, { localModels: () => ['local/dead-1', 'local/ok-1'], modelAvailability });
  assert.deepStrictEqual(g.body.localModels, [
    { id: 'local/dead-1', display: 'dead-1', kind: 'local', available: false, why: 'its model file is missing: dead.gguf' },
    { id: 'local/ok-1', display: 'ok-1', kind: 'local', available: true },
  ]);
  const boom = call('GET', '/api/net/links/' + KITCHEN.id, { localModels: () => ['local/dead-1'], modelAvailability: () => { throw new Error('x'); } });
  assert.deepStrictEqual(boom.body.localModels, [{ id: 'local/dead-1', display: 'dead-1', kind: 'local', available: true }]);
  let ran = 0;
  const shareTool = () => ({ run: async () => { ran++; return 'Nothing to change.'; } });
  const add = await postModels(KITCHEN.id, { models: { add: ['local/dead-1'] } }, { modelAvailability, shareTool });
  assert.strictEqual(add.status, 400);
  assert.deepStrictEqual(add.body, { error: 'dead-1 is not available on this computer, so it cannot be shared.' });
  assert.strictEqual(ran, 0, 'the tool did not run');
  assert.deepStrictEqual(modelsOf(KITCHEN.id), ['local/dead-1'], 'the share is unchanged');
  const rm = await postModels(KITCHEN.id, { models: { remove: ['local/dead-1'] } }, { modelAvailability, shareTool });
  assert.strictEqual(rm.status, 200);
  assert.strictEqual(ran, 1, 'removing reaches the tool');
});
