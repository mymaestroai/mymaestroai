'use strict';
process.env.MMNET_ALLOW_LOOPBACK_INVITE = '1'; // these tests pair over 127.0.0.x (the product refuses loopback invites)
// lib/net/self-name.js, the selfName function in pairing, confirmedBy on links, and GET/PUT /api/net/self-name.
// The settings and accounts modules are replaced in the require cache by in-memory fakes: no real data folder is read or written.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const root = path.join(__dirname, '..', 'lib');

let store = {};
let fakeUsers = [];
const FIRST = () => [{ id: 'u1', role: 'admin', name: 'Sam Owner', createdAt: '2026-01-01T00:00:00.000Z' }];
function stub(name, exports) {
  const f = require.resolve(path.join(root, name));
  const old = require.cache[f];
  require.cache[f] = { id: f, filename: f, loaded: true, exports };
  return () => { if (old) require.cache[f] = old; else delete require.cache[f]; };
}
const restores = [];
test.before(() => {
  restores.push(stub('settings.js', { getSetting: (k, d) => (store[k] !== undefined ? store[k] : d), updateSettings: (p) => { Object.assign(store, p); } }));
  restores.push(stub('auth.js', { getAuth: () => ({ listUsers: () => fakeUsers }) }));   // the real module's shape: users through getAuth()
});
test.after(() => { for (const r of restores) r(); });
test.beforeEach(() => { store = {}; fakeUsers = FIRST(); });

const sn = () => lib('self-name');

test('defaultName: earliest admin, first word of the name, fallbacks, members ignored', () => {
  assert.strictEqual(sn().defaultName({ users: [{ id: 'a', role: 'admin', name: 'Sam Owner', created: 2 }, { id: 'b', role: 'admin', name: 'Owner Two', created: 1 }] }), "Owner's Maestro");
  assert.strictEqual(sn().defaultName({ users: [] }), 'My Maestro');
  assert.strictEqual(sn().defaultName({ users: [{ role: 'member', name: 'Sam', created: 1 }] }), 'My Maestro');
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: '   ', created: 1 }] }), 'My Maestro');
  assert.strictEqual(sn().defaultName({ users: [{ role: 'member', name: 'Sam', created: 1 }, { role: 'admin', name: '  Pat Lee ', created: 5 }] }), "Pat's Maestro");
  assert.strictEqual(sn().defaultName(), 'My Maestro');
});

test('defaultName: email-ish, login-equals-name, and non-first-name first words fall back to My Maestro', () => {
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: 'sam.owner', login: 'sam.owner@example.com', created: 1 }] }), 'My Maestro');
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: 'owner@example.com', created: 1 }] }), 'My Maestro');
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: 'Sam Owner', login: 'sam@example.com', created: 1 }] }), "Sam's Maestro");
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: 'Zoë', created: 1 }] }), "Zoë's Maestro");
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: 'O’Brien Owner', created: 1 }] }), "O’Brien's Maestro");
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: '123 Owner', created: 1 }] }), 'My Maestro');
  const long = 'a'.repeat(75);
  assert.strictEqual(sn().defaultName({ users: [{ role: 'admin', name: `${long} Owner`, created: 1 }] }), 'My Maestro', 'first word of 75 letters makes the result over 80');
});

test('currentName / setName: the setting wins, cleared goes back to the default, bad names are invalid_name', () => {
  assert.strictEqual(sn().currentName(), "Sam's Maestro");
  assert.strictEqual(sn().setName('  Office Maestro '), 'Office Maestro');
  assert.strictEqual(store.netSelfName, 'Office Maestro');
  assert.strictEqual(sn().currentName(), 'Office Maestro');
  sn().setName('');
  assert.strictEqual(sn().currentName(), "Sam's Maestro");
  sn().setName('X'); sn().setName(null);
  assert.strictEqual(sn().currentName(), "Sam's Maestro");
  sn().setName('a'.repeat(80));
  assert.strictEqual(sn().currentName().length, 80);
  for (const bad of ['a'.repeat(81), 'a\nb', 5, {}]) assert.throws(() => sn().setName(bad), (e) => e.code === 'invalid_name', String(bad));
  assert.strictEqual(sn().currentName().length, 80, 'a refused name changes nothing');
});

// ── pairing, in process ──
const { createPairing } = lib('pairing');
const { createKeys } = lib('keys');
const dirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-selfname-'));
test.after(() => { fs.rmSync(dirRoot, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
function fakeLinks() {
  const m = new Map();
  return {
    create(o) { const id = o.id || `lk-${crypto.randomBytes(8).toString('hex')}`; const rec = { ...o, id, userId: null, created: Date.now() }; m.set(id, rec); return { ...rec }; },
    get: (id) => (m.has(id) ? { ...m.get(id) } : null), list: () => [...m.values()], update: () => null, remove: (id) => m.delete(id), on() {}, off() {},
  };
}
let n = 0;
function side(name, selfName) {
  const dir = path.join(dirRoot, `${name}-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const keys = createKeys({ dataDir: dir });
  const links = fakeLinks();
  return { links, pairing: createPairing({ keys, links, selfName, linkPort: () => 47998, onActivate: async () => {} }) };
}
const confirmNow = (s, extra = {}) => { const st = s.pairing.status(); return s.pairing.confirm({ exchangeId: st.exchangeId, fingerprint: st.fingerprint, ...extra }); };
async function pairBoth(L, D, confirmL, confirmD) {
  const w = await L.pairing.open({ kind: 'install', name: 'Peer', addresses: ['127.0.0.1:0'] });
  await D.pairing.redeem({ invite: w.invites[0], name: 'Other' });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'compare');
  const seen = { L: L.pairing.status(), D: D.pairing.status() };
  await confirmNow(L, confirmL); await confirmNow(D, confirmD);
  await waitFor(() => L.pairing.status().state === 'linked' && D.pairing.status().state === 'linked', 'linked');
  return seen;
}

test('pairing: selfName as a function is what the other side receives and what status shows; confirmedBy reaches links.create', async () => {
  const L = side('listener', () => 'Owner Maestro');
  const D = side('dialer', () => 'Sam Maestro');
  const seen = await pairBoth(L, D, { confirmedBy: 'u-listener' }, { confirmedBy: 'u-dialer' });
  assert.strictEqual(seen.L.selfName, 'Owner Maestro');
  assert.strictEqual(seen.D.selfName, 'Sam Maestro');
  const lr = L.links.list()[0]; const dr = D.links.list()[0];
  assert.strictEqual(lr.peerName, 'Sam Maestro');
  assert.strictEqual(dr.peerName, 'Owner Maestro');
  assert.strictEqual(lr.confirmedBy, 'u-listener');
  assert.strictEqual(dr.confirmedBy, 'u-dialer');
});

test('pairing: a selfName function that changes per call sends the same name it shows in status()', async () => {
  const counters = { L: 0, D: 0 };
  const L = side('listener', () => `Name ${++counters.L}`);
  const D = side('dialer', () => `Name ${++counters.D}`);
  const seen = await pairBoth(L, D);
  // each side's sent name (what the peer stored) must equal what status() showed for that exchange
  assert.strictEqual(L.links.list()[0].peerName, seen.D.selfName);
  assert.strictEqual(D.links.list()[0].peerName, seen.L.selfName);
});

test('pairing: a function that throws (or returns nothing) sends Another Maestro', async () => {
  const L = side('listener', () => { throw new Error('boom'); });
  const D = side('dialer', () => '');
  const seen = await pairBoth(L, D);
  assert.strictEqual(seen.L.selfName, 'Another Maestro');
  assert.strictEqual(L.links.list()[0].peerName, 'Another Maestro');
  assert.strictEqual(D.links.list()[0].peerName, 'Another Maestro');
});

// ── links store: confirmedBy ──
test('links: confirmedBy is stored beside the extras, null for an old link, bad values become null', () => {
  const shares = lib('shares'); const { createLinks } = lib('links');
  const dir = fs.mkdtempSync(path.join(dirRoot, 'ln-'));
  shares.setDirForTests(path.join(dir, 'net'));
  try {
    const links = createLinks({ dataDir: dir });
    const a = links.create({ name: 'A', kind: 'install', role: 'listener', confirmedBy: 'u-abc_1' });
    assert.strictEqual(links.get(a.id).confirmedBy, 'u-abc_1');
    assert.strictEqual(links.list().find((x) => x.id === a.id).confirmedBy, 'u-abc_1');
    const b = links.create({ name: 'B', kind: 'install', role: 'listener', confirmedBy: 'x'.repeat(65) });
    assert.strictEqual(links.get(b.id).confirmedBy, null);
    const c = links.create({ name: 'C', kind: 'install', role: 'listener', confirmedBy: { id: 1 } });
    assert.strictEqual(c.confirmedBy, null);
    const file = path.join(dir, 'net', 'keys', 'links-extra.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete j.links[a.id].confirmedBy;   // an old link: written before the field existed
    fs.writeFileSync(file, JSON.stringify(j));
    assert.strictEqual(links.get(a.id).confirmedBy, null);
  } finally { shares.setDirForTests(null); }
});

// ── routes ──
const routes = lib('routes');
const { isAdminSession } = require(path.join(root, 'access'));
const admin = { id: 'u1', login: 'boss', role: 'admin' };
const who = { admin: { hubIdentKind: 'user', hubUser: admin }, member: { hubIdentKind: 'user', hubUser: { id: 'u2', login: 'guest', role: 'member' } } };
async function call(method, url, kind, body, netObj) {
  const req = { method, url, headers: {}, socket: { remoteAddress: '198.51.100.9' }, ...who[kind] };
  const res = {};
  await routes.handle(req, res, {
    pathname: url, isAdminSession, net: netObj || { pairing: {} }, isOn: () => true,
    accountStepUp: () => null, stillAdmin: () => true,
    readBody: async () => (body === undefined ? '' : JSON.stringify(body)),
    jsonResponse: (r, code, data) => { r.code = code; r.data = data; },
  });
  return res;
}

test('routes: GET and PUT /api/net/self-name for an admin; too long is 400 invalid_name; a member is refused', async () => {
  let r = await call('GET', '/api/net/self-name', 'admin');
  assert.strictEqual(r.code, 200);
  assert.deepStrictEqual(r.data, { ok: true, name: "Sam's Maestro", isDefault: true, defaultName: "Sam's Maestro" });
  r = await call('PUT', '/api/net/self-name', 'admin', { name: 'Office' });
  assert.strictEqual(r.code, 200);
  assert.deepStrictEqual(r.data, { ok: true, name: 'Office', isDefault: false });
  r = await call('GET', '/api/net/self-name', 'admin');
  assert.deepStrictEqual(r.data, { ok: true, name: 'Office', isDefault: false, defaultName: "Sam's Maestro" });
  r = await call('PUT', '/api/net/self-name', 'admin', { name: 'a'.repeat(81) });
  assert.strictEqual(r.code, 400);
  assert.deepStrictEqual(r.data, { error: 'invalid_name' });
  assert.strictEqual(store.netSelfName, 'Office');
  r = await call('PUT', '/api/net/self-name', 'admin', {});
  assert.strictEqual(r.code, 400);
  assert.deepStrictEqual(r.data, { error: 'invalid_name' });
  assert.strictEqual(store.netSelfName, 'Office', 'a body without name changes nothing');
  r = await call('PUT', '/api/net/self-name', 'admin', { name: '' });
  assert.deepStrictEqual(r.data, { ok: true, name: "Sam's Maestro", isDefault: true });
  store.netSelfName = 'Kept';
  for (const m of ['GET', 'PUT']) {
    r = await call(m, '/api/net/self-name', 'member', { name: 'Hacked' });
    assert.strictEqual(r.code, 403);
  }
  assert.strictEqual(store.netSelfName, 'Kept');
  r = await call('DELETE', '/api/net/self-name', 'admin');
  assert.strictEqual(r.code, 405);
});

test('routes: the confirm route passes the confirming admin id as confirmedBy', async () => {
  const seen = [];
  const netObj = { pairing: { confirm: async (a) => { seen.push(a); return { state: 'waiting-peer' }; } } };
  const r = await call('POST', '/api/net/pair/confirm', 'admin', { password: 'x', exchangeId: 'e', fingerprint: 'f' }, netObj);
  assert.strictEqual(r.code, 200);
  assert.strictEqual(seen[0].confirmedBy, 'u1');
});
