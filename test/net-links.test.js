'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const shares = require('../lib/net/shares');
const { createLinks } = require('../lib/net/links');

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-links-')); dirs.push(d); return d; };
test.beforeEach(() => { shares.setDirForTests(path.join(tmp(), 'net')); });
test.afterEach(() => { shares.setDirForTests(null); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test('links: create, get, list merge the store record with the extras', () => {
  const dir = tmp();
  const links = createLinks({ dataDir: dir });
  assert.deepStrictEqual(links.list(), []);
  const r = links.create({ name: 'Office', kind: 'install', role: 'dialer', peerName: 'Other', addresses: ['10.0.0.2:47414'] });
  assert.match(r.id, /^lk-[0-9a-f]{16}$/);
  assert.deepStrictEqual({ ...r, id: 'x', created: 0 }, { id: 'x', name: 'Office', kind: 'install', userId: null, role: 'dialer', state: 'active', created: 0, peerName: 'Other', addresses: ['10.0.0.2:47414'], flagged: null, confirmedBy: null });
  assert.ok(r.created > 0);
  assert.deepStrictEqual(links.get(r.id), r);
  assert.strictEqual(links.get('lk-nope00'), null);
  const l = links.create({ name: 'Home', kind: 'device', role: 'listener', state: 'pairing', addresses: ['ignored:1'] });
  assert.deepStrictEqual(l.addresses, []);
  assert.strictEqual(l.state, 'pairing');
  assert.notStrictEqual(l.id, r.id);
  assert.strictEqual(links.list().length, 2);
  // the store holds only the five fields; the extras are in links-extra.json
  assert.deepStrictEqual(Object.keys(shares.getLink(r.id)).sort(), ['created', 'id', 'kind', 'name', 'rev', 'role', 'state', 'userId']   /* rev: the share store's link revision (package S) */);
  const extra = JSON.parse(fs.readFileSync(path.join(dir, 'net', 'keys', 'links-extra.json'), 'utf8'));
  assert.strictEqual(extra.version, 1);
  assert.deepStrictEqual(extra.links[r.id], { peerName: 'Other', addresses: ['10.0.0.2:47414'], flagged: null });
  assert.strictEqual(fs.statSync(path.join(dir, 'net', 'keys', 'links-extra.json')).mode & 0o777, 0o600);
});

test('links: create refuses bad input', () => {
  const links = createLinks({ dataDir: tmp() });
  assert.throws(() => links.create({ name: '', kind: 'install', role: 'dialer' }));
  assert.throws(() => links.create({ name: 'a', kind: 'robot', role: 'dialer' }));
  assert.throws(() => links.create({ name: 'a', kind: 'install', role: 'both' }));
  assert.throws(() => links.create({ name: 'a', kind: 'install', role: 'dialer', state: 'suspect' }));
  assert.deepStrictEqual(links.list(), []);
});

test('links: update splits fields; kind, role, id and created are ignored', () => {
  const links = createLinks({ dataDir: tmp() });
  const r = links.create({ name: 'A', kind: 'station', role: 'dialer', addresses: ['h:1'] });
  const u = links.update(r.id, { id: 'lk-evil000', role: 'listener', kind: 'device', created: 1, peerName: 'x', state: 'flagged', flagged: { at: 5, addresses: ['a', 'b'] }, name: 'B', addresses: ['h:2'], userId: 'u1' });
  assert.strictEqual(u.id, r.id);
  assert.strictEqual(u.role, 'dialer');
  assert.strictEqual(u.kind, 'station');
  assert.strictEqual(u.created, r.created);
  assert.strictEqual(u.peerName, 'x');
  assert.strictEqual(u.state, 'flagged');
  assert.deepStrictEqual(u.flagged, { at: 5, addresses: ['a', 'b'] });
  assert.strictEqual(u.name, 'B');
  assert.deepStrictEqual(u.addresses, ['h:2']);
  assert.strictEqual(u.userId, 'u1');
  assert.deepStrictEqual(links.get(r.id), u);
  assert.strictEqual(links.update('lk-missing0', { name: 'x' }), null);
  assert.throws(() => links.update(r.id, { state: 'suspect' }));
  assert.throws(() => links.update(r.id, { state: 'weird' }));
  // an extras-only update does not touch the store record
  const before = JSON.stringify(shares.getLink(r.id));
  links.update(r.id, { flagged: null, peerName: 'y' });
  assert.strictEqual(JSON.stringify(shares.getLink(r.id)), before);
  assert.strictEqual(links.get(r.id).flagged, null);
});

test('links: remove sets state removed, keeps the record and never calls removeLink', () => {
  let removed = 0;
  const store = { ...shares, removeLink(id) { removed++; return shares.removeLink(id); } };
  const links = createLinks({ dataDir: tmp(), store });
  const r = links.create({ name: 'A', kind: 'install', role: 'listener' });
  assert.strictEqual(links.remove(r.id).state, 'removed');
  assert.strictEqual(links.get(r.id).state, 'removed');
  assert.strictEqual(links.list().length, 1);
  assert.strictEqual(links.remove('lk-missing0'), null);
  assert.strictEqual(removed, 0);
});

test('links: changed events and on/off/once', () => {
  const links = createLinks({ dataDir: tmp() });
  let n = 0;
  const fn = () => { n += 1; };
  links.on('changed', fn);
  const r = links.create({ name: 'A', kind: 'install', role: 'listener' });
  links.update(r.id, { name: 'B' });
  links.remove(r.id);
  assert.strictEqual(n, 3);
  links.off('changed', fn);
  links.update('lk-missing0', {});
  links.create({ name: 'C', kind: 'install', role: 'listener' });
  assert.strictEqual(n, 3);
  let once = 0;
  links.once('changed', () => { once += 1; });
  links.create({ name: 'D', kind: 'install', role: 'listener' });
  links.create({ name: 'E', kind: 'install', role: 'listener' });
  assert.strictEqual(once, 1);
});

test('links: files are re-read after an outside write; no tmp leftovers', () => {
  const dir = tmp();
  const links = createLinks({ dataDir: dir });
  const r = links.create({ name: 'A', kind: 'install', role: 'dialer', addresses: ['h:1'] });
  const file = path.join(dir, 'net', 'keys', 'links-extra.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.links[r.id].peerName = 'Changed outside';
  fs.writeFileSync(file, JSON.stringify(j));
  assert.strictEqual(links.get(r.id).peerName, 'Changed outside');
  shares.saveLink({ ...shares.getLink(r.id), name: 'Renamed outside' });
  assert.strictEqual(links.get(r.id).name, 'Renamed outside');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'net', 'keys')), ['links-extra.json']);
});

test('links: a damaged extras file throws instead of being overwritten', () => {
  const dir = tmp();
  const links = createLinks({ dataDir: dir });
  const r = links.create({ name: 'A', kind: 'install', role: 'listener' });
  const file = path.join(dir, 'net', 'keys', 'links-extra.json');
  fs.writeFileSync(file, '{ nope');
  assert.throws(() => links.list(), (e) => e.code === 'LINKS_CORRUPT');
  assert.throws(() => links.update(r.id, { peerName: 'x' }), (e) => e.code === 'LINKS_CORRUPT');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ nope');
});

test('links: a fake store can be injected; two instances do not share events', () => {
  const recs = [];
  const store = {
    listLinks: () => recs.map((r) => ({ ...r })),
    getLink: (id) => { const r = recs.find((x) => x.id === id); return r ? { ...r } : null; },
    saveLink: (r) => { const i = recs.findIndex((x) => x.id === r.id); if (i >= 0) recs[i] = { ...r }; else recs.push({ ...r }); return { ...r }; },
    removeLink: () => { throw new Error('must not be called'); },
  };
  const a = createLinks({ dataDir: tmp(), store });
  const b = createLinks({ dataDir: tmp(), store });
  let hits = 0;
  b.on('changed', () => { hits += 1; });
  const r = a.create({ name: 'A', kind: 'install', role: 'listener' });
  assert.strictEqual(recs.length, 1);
  assert.strictEqual(hits, 0);
  assert.strictEqual(a.get(r.id).name, 'A');
  a.remove(r.id);
  assert.strictEqual(recs[0].state, 'removed');
});
