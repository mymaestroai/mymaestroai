'use strict';
process.env.MMNET_ALLOW_LOOPBACK_INVITE = '1'; // these tests pair over 127.0.0.x (the product refuses loopback invites)
// MyMaestroNet package E, failing cases against TWO (or more) REAL PROCESSES: every node is a separate Node process (test/fixtures/net-node.js,
// started with child_process.fork and controlled over IPC), each with its own data folder, talking over real TCP on 127.0.0.1.
// Crafted clients (wrong keys, old TLS, resumed sessions, a man in the middle) run in this process.
// Test-mode key access: the fixture answers 'raw' only with MMNET_TEST_RAW=1, set here for the children.
// Every test says which protection it checks and what would break it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { fork, execFileSync } = require('node:child_process');

// A throwaway install: lib/net modules (and the child processes' fixture) resolve data/ from their own install folder, so they are
// loaded from a copy and the real data/ is never touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const inst = makeIsolatedInstall('mmnet-2p-inst-', { copy: ['test/fixtures/net-node.js'] });
const LIB = path.join(inst.lib, 'net');
const lib = (n) => require(path.join(LIB, n));
const addr = lib('addr');
const codeLib = lib('pairing/code');
const sessionLib = lib('pairing/session');
const fpLib = lib('pairing/fingerprint');
const { createKeys } = lib('keys');
const { createConn } = lib('conn');
const { createPairListener } = lib('listener');
const { connectPair } = lib('dialer');
const { makeIdentity } = require('./helpers/net-w4-tls');

const FIXTURE = path.join(inst.inst, 'test', 'fixtures', 'net-node.js');
const EXPORTER_LABEL = 'EXPORTER-MyMaestroNet-v1';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-2p-'));
const nodes = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.after(async () => {
  for (const n of nodes) n.kill();
  await sleep(100);
  fs.rmSync(root, { recursive: true, force: true });
});

// ───────────── helpers ─────────────

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitFor(label, fn, ms = 15000, step = 80) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); } catch (e) { last = null; }
    if (last) return last;
    if (Date.now() >= end) throw new Error(`timed out waiting for: ${label}`);
    await sleep(step);
  }
}

let dirCounter = 0;
function makeDir(name) {
  const dir = path.join(root, `${name}-${++dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return dir;
}

/** One node = one child process on one data folder. Not started (the switch off) until start() is called. */
async function spawnNode(name, { dataDir, port } = {}) {
  const dir = dataDir || makeDir(name);
  const listenPort = port || await freePort();
  const n = { name, dataDir: dir, port: listenPort, child: null, pending: new Map(), nextId: 1, exited: null };
  const env = { ...process.env, MMNET_NODE: JSON.stringify({ dataDir: dir, selfName: name }), MMNET_TEST_RAW: '1' };
  const child = fork(FIXTURE, [], { env, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  n.child = child;
  n.exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${name}: child did not start`)), 15000);
    child.on('message', (m) => {
      if (m && m.ready) { clearTimeout(t); resolve(); return; }
      if (!m || typeof m.id !== 'number') return;
      const p = n.pending.get(m.id);
      if (!p) return;
      n.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(Object.assign(new Error(m.error), { code: m.code }));
    });
    child.once('error', reject);
  });
  child.on('exit', () => { for (const p of n.pending.values()) p.reject(new Error(`${name}: process exited`)); n.pending.clear(); });
  nodes.add(n);
  n.cmd = (cmd, args = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    if (n.child.exitCode !== null || n.child.signalCode !== null || !n.child.connected) { reject(new Error(`${name}: process is gone`)); return; }
    const id = n.nextId++;
    const t = setTimeout(() => { n.pending.delete(id); reject(new Error(`${name}: ${cmd} timed out`)); }, timeoutMs);
    n.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    n.child.send({ id, cmd, ...args });
  });
  n.kill = () => { try { n.child.kill('SIGKILL'); } catch { /* gone */ } };
  /** An orderly end (the child stops its net, then exits). */
  n.stop = async () => {
    try { await n.cmd('exit', {}, 5000); } catch { /* below */ }
    await Promise.race([n.exited, sleep(4000)]);
    n.kill();
    await n.exited;
  };
  n.settings = (enabled = true) => ({ net: { enabled, listen: [`127.0.0.1:${n.port}`] } });
  n.start = (enabled = true) => n.cmd('start', { settings: n.settings(enabled) });
  n.connInfo = () => n.cmd('connInfo');
  n.link = async (id) => (await n.cmd('status')).links.find((l) => l.id === id) || null;
  await ready;
  return n;
}

/** A started node (switch on). */
async function startedNode(name, opts) {
  const n = await spawnNode(name, opts);
  await n.start(true);
  return n;
}

/** A listens (window), B redeems; both show the same fingerprint, both confirm; both end 'linked'. */
async function pair(A, B, { kind = 'device' } = {}) {
  const w = await A.cmd('open', { args: { minutes: 5, addresses: ['127.0.0.1:0'], kind, name: `${A.name}-to-${B.name}` } });
  await B.cmd('redeem', { args: { invite: w.invites[0], name: `${B.name}-to-${A.name}` } });
  const sa = await waitFor(`${A.name} compare`, async () => { const s = await A.cmd('pairStatus'); return s.state === 'compare' ? s : null; });
  const sb = await waitFor(`${B.name} compare`, async () => { const s = await B.cmd('pairStatus'); return s.state === 'compare' ? s : null; });
  assert.strictEqual(sa.fingerprint, sb.fingerprint, 'both owners must be shown the SAME fingerprint');
  assert.match(sa.fingerprint, /^([0-9A-Z]{4} ){6}[0-9A-Z]{4}$/);
  await A.cmd('confirm');
  await B.cmd('confirm');
  const fa = await waitFor(`${A.name} linked`, async () => { const s = await A.cmd('pairStatus'); return s.state === 'linked' ? s : null; });
  const fb = await waitFor(`${B.name} linked`, async () => { const s = await B.cmd('pairStatus'); return s.state === 'linked' ? s : null; });
  assert.strictEqual(fa.linkId, fb.linkId, 'both sides hold the same link id');
  return { linkId: fa.linkId, fingerprint: sa.fingerprint, window: w };
}

const liveOf = async (n, linkId) => (await n.connInfo()).find((c) => c.linkId === linkId) || null;
const waitLive = (n, linkId, ms = 20000) => waitFor(`${n.name} live ${linkId}`, () => liveOf(n, linkId), ms);

/** The key material of a link as the owning child reports it (test mode). */
async function identityOf(n, linkId) {
  const r = await n.cmd('raw', { op: 'tls', linkId });
  return { key: r.key, cert: r.cert, passphrase: r.passphrase, spkiHex: r.spkiHex, fpHex: r.fpHex, route: r.pin.route, pin: r.pin };
}

/**
 * A crafted TLS client. Resolves after the socket closed or waitMs. opts: id {key,cert,passphrase}, servername, alpn, maxVersion, session,
 * localAddress, answerPings (uses the product's conn to answer PING), hold (leave the socket open), waitMs.
 * out: connected, error, data (every byte received), closed, reused, protocol, sessions[], sock, exporter (hex), conn.
 */
function craft({ port, servername, id, alpn = ['mmnet/1'], maxVersion, minVersion, session, localAddress, answerPings = false, hold = false, waitMs = 1500, host = '127.0.0.1' }) {
  return new Promise((resolve) => {
    const out = { connected: false, error: null, data: Buffer.alloc(0), closed: false, reused: null, protocol: null, alpn: null, sessions: [], sock: null, exporter: null, conn: null };
    const sock = tls.connect({
      host, port, servername, ALPNProtocols: alpn, rejectUnauthorized: false, checkServerIdentity: () => undefined,
      ...(id ? { key: id.key, cert: id.cert, ...(id.passphrase ? { passphrase: id.passphrase } : {}) } : {}),
      ...(maxVersion ? { maxVersion } : {}), ...(minVersion ? { minVersion } : {}), ...(session ? { session } : {}), ...(localAddress ? { localAddress } : {}),
    });
    out.sock = sock;
    let fin = false;
    const done = () => { if (fin) return; fin = true; clearTimeout(timer); if (!hold) sock.destroy(); resolve(out); };
    const timer = setTimeout(done, waitMs);
    sock.on('session', (s) => { out.sessions.push(s); });
    sock.on('data', (d) => { out.data = Buffer.concat([out.data, d]); });
    sock.on('error', (e) => { out.error = e; });
    sock.on('close', () => { out.closed = true; done(); });
    sock.on('secureConnect', () => {
      out.connected = true; out.reused = sock.isSessionReused(); out.protocol = sock.getProtocol(); out.alpn = sock.alpnProtocol;
      try { out.exporter = sock.exportKeyingMaterial(32, EXPORTER_LABEL, Buffer.alloc(0)).toString('hex'); } catch { /* none */ }
      if (answerPings) {
        out.data = Buffer.alloc(0);
        out.conn = createConn({ socket: sock, linkId: 'crafted', role: 'dialer', epoch: 1, exporter: Buffer.from(out.exporter, 'hex'), keyOps: {}, log: () => {} });
        out.conn.stream.on('data', () => {}); out.conn.stream.on('error', () => {});
      }
    });
  });
}

function snapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { out[`${r}/`] = 'dir'; walk(f, r); }
      else out[r] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}

function tcpRefused(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', (e) => resolve(e && e.code === 'ECONNREFUSED'));
  });
}

/** A certificate for an EXISTING key with the given dates (openssl 3 `ca -selfsign`, a temporary config, as helpers/net-w4-tls.js does). */
function certForKey(dir, name, keyPem, passphrase, notBefore, notAfter) {
  const keyFile = path.join(dir, `${name}.key.pem`);
  fs.writeFileSync(keyFile, crypto.createPrivateKey({ key: keyPem, passphrase }).export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const caDir = path.join(dir, `${name}.ca`);
  fs.mkdirSync(caDir);
  fs.writeFileSync(path.join(caDir, 'index.txt'), '');
  fs.writeFileSync(path.join(caDir, 'serial'), '01\n');
  const conf = path.join(caDir, 'ca.cnf');
  fs.writeFileSync(conf, [
    '[ca]', 'default_ca = CA_default',
    '[CA_default]', `dir = ${caDir}`, `database = ${caDir}/index.txt`, `new_certs_dir = ${caDir}`, `serial = ${caDir}/serial`,
    'default_md = sha256', 'policy = policy_any', 'unique_subject = no', 'copy_extensions = none',
    '[policy_any]', 'commonName = supplied',
    '[req]', 'distinguished_name = dn', 'prompt = no',
    '[dn]', 'CN = MyMaestroNet link', '',
  ].join('\n'));
  const csr = path.join(caDir, 'req.pem');
  const certFile = path.join(dir, `${name}.cert.pem`);
  const ssl = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  ssl(['req', '-new', '-config', conf, '-key', keyFile, '-out', csr]);
  ssl(['ca', '-batch', '-selfsign', '-config', conf, '-in', csr, '-keyfile', keyFile, '-out', certFile, '-notext', '-startdate', notBefore, '-enddate', notAfter]);
  return fs.readFileSync(certFile, 'utf8');
}

const T = { timeout: 90000 };

// ───────────── 1 ─────────────

test('1. pair through the API (same fingerprint on both), then B dials A: one live connection each side, same linkId, same exporter, APP bytes both ways', T, async () => {
  const A = await startedNode('a1');
  const B = await startedNode('b1');
  const p = await pair(A, B);
  const la = await waitLive(A, p.linkId);
  const lb = await waitLive(B, p.linkId);
  assert.strictEqual(la.linkId, lb.linkId);
  assert.strictEqual(la.role, 'listener');
  assert.strictEqual(lb.role, 'dialer');
  assert.strictEqual((await A.connInfo()).length, 1);
  assert.strictEqual((await B.connInfo()).length, 1);
  // The exporter is bound to the TLS session of exactly this connection: equal on both ends, 32 bytes, not all zero.
  // (If a side took its exporter from another label, or from another session, the two values would differ.)
  assert.match(la.exporter, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(la.exporter, '0'.repeat(64));
  assert.strictEqual(la.exporter, lb.exporter);
  // the records: A listens, B dials the address of A's link port
  const ra = await A.link(p.linkId);
  const rb = await B.link(p.linkId);
  assert.strictEqual(ra.role, 'listener'); assert.strictEqual(ra.state, 'active');
  assert.strictEqual(rb.role, 'dialer'); assert.strictEqual(rb.state, 'active');
  assert.deepStrictEqual(rb.addresses, [`127.0.0.1:${A.port}`]);
  // APP bytes both ways
  await A.cmd('appWrite', { linkId: p.linkId, text: 'hello from A' });
  await B.cmd('appWrite', { linkId: p.linkId, text: 'hello from B' });
  assert.strictEqual(await B.cmd('appRead', { linkId: p.linkId, min: 12 }), 'hello from A');
  assert.strictEqual(await A.cmd('appRead', { linkId: p.linkId, min: 12 }), 'hello from B');
});

// ───────────── 2 ─────────────

test('2. a crafted client with a wrong key is refused on the link route: no live connection on A and no byte read by the client (a pin check that is missing would let it in)', T, async () => {
  const A = await startedNode('a2');
  const B = await startedNode('b2');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const idB = await identityOf(B, p.linkId);
  await B.stop();   // only crafted clients now
  await waitFor('A drops B', async () => (await A.connInfo()).length === 0);
  const evil = makeIdentity(root, `evil2-${Date.now()}`);
  assert.notStrictEqual(evil.fp, idB.fpHex);
  const r = await craft({ port: A.port, servername: idA.route, id: evil, waitMs: 1500 });
  assert.strictEqual(r.data.length, 0, 'nothing was written to the refused client');
  assert.strictEqual(r.closed, true, 'the socket was closed by A');
  assert.strictEqual((await A.connInfo()).length, 0, 'no live connection appeared');
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
  // the same attempt with no certificate at all
  const r0 = await craft({ port: A.port, servername: idA.route, waitMs: 1500 });
  assert.strictEqual(r0.data.length, 0);
  assert.strictEqual((await A.connInfo()).length, 0);
  // control: B's real key on the same route DOES get in (so the checks above are not passing for another reason)
  const ok = await craft({ port: A.port, servername: idA.route, id: idB, hold: true, answerPings: true, waitMs: 600 });
  const live = await waitLive(A, p.linkId, 5000);
  assert.strictEqual(live.exporter, ok.exporter);
  ok.sock.destroy();
});

// ───────────── 3 ─────────────

test('3. (R14) another link\'s valid key on this link\'s route is refused; on its own route it gets its own link only', T, async () => {
  const A = await startedNode('a3');
  const B = await startedNode('b3');
  const C = await startedNode('c3');
  const p1 = await pair(A, B);
  const p2 = await pair(A, C);
  assert.notStrictEqual(p1.linkId, p2.linkId);
  const b1 = await waitLive(A, p1.linkId);
  await waitLive(A, p2.linkId);
  const route1 = (await identityOf(A, p1.linkId)).route;
  const route2 = (await identityOf(A, p2.linkId)).route;
  assert.notStrictEqual(route1, route2);
  const idC = await identityOf(C, p2.linkId);
  const idB = await identityOf(B, p1.linkId);
  assert.notStrictEqual(idC.fpHex, idB.fpHex);
  // C's key is valid for link 2 (and is pinned there), but link 1's route is B's: refused, and B's connection stays untouched
  const bad = await craft({ port: A.port, servername: route1, id: idC, waitMs: 1500 });
  assert.strictEqual(bad.data.length, 0);
  assert.strictEqual(bad.closed, true);
  const afterBad = await liveOf(A, p1.linkId);
  assert.ok(afterBad, 'link 1 is still live');
  assert.strictEqual(afterBad.epoch, b1.epoch, 'link 1\'s connection was not replaced by C\'s key');
  assert.strictEqual(afterBad.exporter, b1.exporter);
  assert.strictEqual((await A.link(p1.linkId)).state, 'active', 'and not flagged');
  // on its own route C gets ITS link only (C's real process is stopped so that the crafted client is the only holder of the key)
  await C.stop();
  await waitFor('A drops C', async () => !(await liveOf(A, p2.linkId)));
  const good = await craft({ port: A.port, servername: route2, id: idC, hold: true, answerPings: true, waitMs: 600 });
  const l2 = await waitLive(A, p2.linkId, 5000);
  assert.strictEqual(l2.exporter, good.exporter, 'link 2 is this crafted connection');
  const list = await A.connInfo();
  assert.deepStrictEqual(list.map((c) => c.linkId).sort(), [p1.linkId, p2.linkId].sort());
  const l1 = list.find((c) => c.linkId === p1.linkId);
  assert.strictEqual(l1.exporter, b1.exporter, 'link 1 still belongs to B\'s connection, never to C\'s');
  assert.notStrictEqual(l1.exporter, good.exporter);
  good.sock.destroy();
});

// ───────────── 4 ─────────────

test('4. a resumed session is not resumed: a session saved from a good connection and offered again gives isSessionReused() false and the key is checked again', T, async () => {
  const A = await startedNode('a4');
  const B = await startedNode('b4');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const idB = await identityOf(B, p.linkId);
  await B.stop();
  await waitFor('A drops B', async () => (await A.connInfo()).length === 0);

  // Control: a server that DOES resume: the client below collects a session and the second connection is seen as reused. So a
  // "false" on A below means A refused to resume, not that this client cannot resume.
  const ctl = makeIdentity(root, `ctl4-${Date.now()}`);
  const ctlServer = tls.createServer({ key: ctl.key, cert: ctl.cert, maxVersion: 'TLSv1.3' }, (s) => { s.on('error', () => {}); s.write('x'); });
  await new Promise((r) => ctlServer.listen(0, '127.0.0.1', r));
  const ctlPort = ctlServer.address().port;
  let ctlSession;
  try {
    const c1 = await craft({ port: ctlPort, waitMs: 700, alpn: undefined });
    assert.ok(c1.sessions.length >= 1, 'control: a ticket-issuing server gives the client a session');
    const c2 = await craft({ port: ctlPort, waitMs: 500, session: c1.sessions[0], alpn: undefined });
    assert.strictEqual(c2.reused, true, 'control: that session resumes on the control server');
    ctlSession = c1.sessions[0];
  } finally { await new Promise((r) => ctlServer.close(r)); }

  // a good connection to A; the session it saved (if A hands one out) is the one offered again
  const g1 = await craft({ port: A.port, servername: idA.route, id: idB, answerPings: true, waitMs: 900 });
  assert.strictEqual(g1.connected, true);
  assert.strictEqual(g1.protocol, 'TLSv1.3');
  const saved = g1.sessions[0] || ctlSession;
  await waitFor('A drops the first', async () => !(await liveOf(A, p.linkId)));
  // offered again with the right key: a full handshake (not reused), the key is pin-checked again and the connection is live
  const g2 = await craft({ port: A.port, servername: idA.route, id: idB, session: saved, hold: true, answerPings: true, waitMs: 800 });
  assert.strictEqual(g2.connected, true);
  assert.strictEqual(g2.reused, false, 'isSessionReused() is false');
  const l2 = await waitLive(A, p.linkId, 5000);
  assert.strictEqual(l2.exporter, g2.exporter, 'a fresh exporter: this is a new key exchange, not a resumed one');
  g2.sock.destroy();
  await waitFor('A drops the second', async () => !(await liveOf(A, p.linkId)));
  // offered again with a WRONG key: no resumption carries it past the pin check
  const evil = makeIdentity(root, `evil4-${Date.now()}`);
  const g3 = await craft({ port: A.port, servername: idA.route, id: evil, session: saved, waitMs: 1500 });
  assert.strictEqual(g3.reused, false);
  assert.strictEqual(g3.data.length, 0);
  assert.strictEqual(g3.closed, true);
  assert.strictEqual(await liveOf(A, p.linkId), null);
});

// No ticket can resume a link connection. With SSL_OP_NO_TICKET, OpenSSL's TLS 1.3 server still sends stateful tickets (Node has no option
// for zero tickets), but a stateful ticket only resumes from the server's session cache, and the listener keeps none (newSession stores
// nothing, resumeSession returns nothing). This test offers back EVERY ticket A sent: each one gets a full handshake and a fresh pin check.
// It fails if the listener (or its per-link SNI context) ever keeps a session cache or issues stateless tickets.
test('4b. every session ticket the listener sends is useless: offered back, each gets a full handshake', T, async () => {
  const A = await startedNode('a4b');
  const B = await startedNode('b4b');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const idB = await identityOf(B, p.linkId);
  await B.stop();
  await waitFor('A drops B', async () => (await A.connInfo()).length === 0);
  const g1 = await craft({ port: A.port, servername: idA.route, id: idB, answerPings: true, waitMs: 900 });
  assert.strictEqual(g1.protocol, 'TLSv1.3');
  for (const saved of g1.sessions) {
    const again = await craft({ port: A.port, servername: idA.route, id: idB, session: saved, answerPings: true, waitMs: 600 });
    assert.strictEqual(again.protocol, 'TLSv1.3');
    assert.strictEqual(again.reused, false, 'a ticket from A is never resumed');
  }
});

// ───────────── 5 ─────────────

test('5. an old protocol version (TLS 1.2 only) is refused in the handshake', T, async () => {
  const A = await startedNode('a5');
  const B = await startedNode('b5');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const idB = await identityOf(B, p.linkId);
  await B.stop();
  await waitFor('A drops B', async () => (await A.connInfo()).length === 0);
  // with B's real key, so only the version can be the reason
  const old = await craft({ port: A.port, servername: idA.route, id: idB, maxVersion: 'TLSv1.2', waitMs: 2000 });
  assert.strictEqual(old.connected, false, 'no TLS 1.2 handshake completes');
  assert.ok(old.error, 'the handshake fails with an error');
  assert.strictEqual(old.protocol, null);
  assert.strictEqual(old.data.length, 0);
  assert.strictEqual((await A.connInfo()).length, 0);
  // control: the same key with TLS 1.3 is accepted
  const ok = await craft({ port: A.port, servername: idA.route, id: idB, hold: true, answerPings: true, waitMs: 600 });
  assert.strictEqual(ok.protocol, 'TLSv1.3');
  await waitLive(A, p.linkId, 5000);
  ok.sock.destroy();
});

// ───────────── 6 ─────────────

test('6. pairing outside the window: a redeem after cancel, and after expiry (0.02 minutes), fails and A writes nothing', T, async () => {
  const A = await startedNode('a6');
  const B = await startedNode('b6');
  // cancelled
  const w1 = await A.cmd('open', { args: { minutes: 5, addresses: ['127.0.0.1:0'], kind: 'device', name: 'x' } });
  await A.cmd('cancel');
  assert.strictEqual((await A.cmd('pairStatus')).state, 'cancelled');
  const snap1 = snapshot(path.join(A.dataDir, 'net'));
  await assert.rejects(B.cmd('redeem', { args: { invite: w1.invites[0], name: 'late' } }), (e) => e.code === 'connect_failed');
  await sleep(500);
  assert.deepStrictEqual(snapshot(path.join(A.dataDir, 'net')), snap1, 'A wrote nothing for the redeem after the cancel');
  assert.deepStrictEqual((await A.cmd('status')).links, []);
  // expired
  const w2 = await A.cmd('open', { args: { minutes: 0.02, addresses: ['127.0.0.1:0'], kind: 'device', name: 'y' } });
  await waitFor('window expires', async () => (await A.cmd('pairStatus')).state !== 'open', 6000, 100);
  assert.strictEqual((await A.cmd('pairStatus')).reason, 'expired');
  const snap2 = snapshot(path.join(A.dataDir, 'net'));
  await assert.rejects(B.cmd('redeem', { args: { invite: w2.invites[0], name: 'late2' } }), (e) => e.code === 'connect_failed');
  await sleep(500);
  assert.deepStrictEqual(snapshot(path.join(A.dataDir, 'net')), snap2, 'A wrote nothing for the redeem after the expiry');
  assert.deepStrictEqual((await A.cmd('status')).links, []);
  // B made no link either and kept no pending key
  assert.deepStrictEqual((await B.cmd('status')).links, []);
  const pendingB = path.join(B.dataDir, 'net', 'keys', 'pending');
  assert.deepStrictEqual(fs.existsSync(pendingB) ? fs.readdirSync(pendingB) : [], []);
  // control: with a window open, the same invite style does pair
  const p = await pair(A, B);
  assert.ok(p.linkId);
});

// ───────────── 7 ─────────────

function lineReader(sock) {
  const queue = [];
  let waiter = null;
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!l) continue;
      const m = JSON.parse(l);
      if (waiter) { const w = waiter; waiter = null; w(m); } else queue.push(m);
    }
  });
  return {
    next: (ms = 8000) => new Promise((resolve, reject) => {
      if (queue.length) { resolve(queue.shift()); return; }
      const t = setTimeout(() => { waiter = null; reject(new Error('relay: timed out waiting for a message')); }, ms);
      waiter = (m) => { clearTimeout(t); resolve(m); };
    }),
  };
}
const spkiOfSock = (s) => s.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' });
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const sendLine = (s, o) => s.write(`${JSON.stringify(o)}\n`);

test('7. a third party in the middle that knows the code: A and B are shown different fingerprints', T, async () => {
  // The relay (here in the parent; deviation from "a third child" is only where it runs) knows the invite code. It is the listener toward B
  // (its own pending key, CPace responder) and the dialer toward A (its own pending key, CPace initiator), runs both sessions, and relays the names.
  // The fingerprint is built from the TWO TLS keys of each leg, so each owner sees a value that includes the relay's key. If the fingerprint
  // were derived from the code only (or from the other side's key alone), both owners would see the same value and this test would fail.
  const A = await startedNode('a7');
  const B = await startedNode('b7');
  const mDir = makeDir('m7');
  const keysM = createKeys({ dataDir: mDir, hubKeyFile: path.join(mDir, '.auth-key') });
  const w = await A.cmd('open', { args: { minutes: 5, addresses: ['127.0.0.1:0'], kind: 'device', name: 'victim' } });
  const inv = addr.parseInvite(w.invites[0]);
  const pc = codeLib.parseCode(inv.code);
  const pendL = await keysM.newPending();   // the key M shows to B
  const pendD = await keysM.newPending();   // the key M shows to A
  const seen = { spkiA: null, spkiB: null, exporterA: null, exporterB: null };
  let relayDone;
  const relayFinished = new Promise((r) => { relayDone = r; });
  let relayError = null;
  const sockets = [];

  async function relay(sockB, info) {
    sockets.push(sockB);
    const rb = lineReader(sockB);
    try {
      const exporterB = sockB.exportKeyingMaterial(32, sessionLib.EXPORTER_LABEL);
      seen.spkiB = spkiOfSock(sockB);
      seen.exporterB = exporterB;
      const sessL = sessionLib.listenerSide({ listenerFp: pendL.fp, dialerFp: sha256(seen.spkiB), exporter: exporterB, secret: pc.secret });
      const startB = await rb.next();
      info.release();
      assert.strictEqual(startB.t, 'pair_start');
      // toward A
      const sockA = await connectPair({ host: inv.host, port: inv.port, keys: keysM, pairId: pendD.pairId });
      sockets.push(sockA);
      const ra = lineReader(sockA);
      seen.spkiA = spkiOfSock(sockA);
      seen.exporterA = sockA.exportKeyingMaterial(32, sessionLib.EXPORTER_LABEL);
      const sessD = sessionLib.dialerSide({ listenerFp: sha256(seen.spkiA), dialerFp: pendD.fp, exporter: sockA.exportKeyingMaterial(32, sessionLib.EXPORTER_LABEL), secret: pc.secret });
      const first = sessD.start();
      sendLine(sockA, { t: 'pair_start', n: pc.pairingNumber, Ya: first.Ya });
      const ansA = await ra.next();
      const confA = sessD.answer(ansA);
      sendLine(sockA, { t: 'pair_confirm', tag: confA.tag });
      sendLine(sockA, { t: 'names', sealed: sessD.sealPayload({ name: 'relay-as-B' }) });
      const namesA = await ra.next();
      const pa = sessD.openPayloadJson(namesA.sealed);   // { name, kind } of A
      // toward B
      const ansB = sessL.answer({ Ya: startB.Ya });
      sendLine(sockB, { t: 'pair_answer', Yb: ansB.Yb, tag: ansB.tag });
      const confB = await rb.next();
      sessL.confirm({ tag: confB.tag });
      sendLine(sockB, { t: 'names', sealed: sessL.sealPayload({ name: 'relay-as-A', kind: pa.kind }) });
      await rb.next();   // B's names
      relayDone(true);
    } catch (e) { relayError = e; relayDone(false); }
  }

  const listenerM = createPairListener({
    keys: keysM, pairId: pendL.pairId, targets: addr.listenTargets(['127.0.0.1:0']),
    onSocket: (sock, info) => { relay(sock, info); },
  });
  try {
    await listenerM.start();
    const portM = listenerM.ports()[0].port;
    // B is told to redeem against the relay's address with the real code
    await B.cmd('redeem', { args: { invite: addr.formatInvite({ host: '127.0.0.1', port: portM, code: inv.code }), name: 'B' } });
    assert.strictEqual(await relayFinished, true, `relay failed: ${relayError && relayError.message}`);
    const sa = await waitFor('A compare', async () => { const s = await A.cmd('pairStatus'); return s.state === 'compare' ? s : null; });
    const sb = await waitFor('B compare', async () => { const s = await B.cmd('pairStatus'); return s.state === 'compare' ? s : null; });
    assert.notStrictEqual(sa.fingerprint, sb.fingerprint, 'the two owners are shown different fingerprints');
    // and exactly the values the design gives: each leg is (listener key, dialer key) of THAT leg
    assert.strictEqual(sa.fingerprint, fpLib.displayFingerprint(fpLib.linkFingerprint(sha256(seen.spkiA), pendD.fp, seen.exporterA)));
    assert.strictEqual(sb.fingerprint, fpLib.displayFingerprint(fpLib.linkFingerprint(pendL.fp, sha256(seen.spkiB), seen.exporterB)));
    // nothing is linked; both cancel and nothing remains
    await A.cmd('cancel'); await B.cmd('cancel');
    assert.deepStrictEqual((await A.cmd('status')).links, []);
    assert.deepStrictEqual((await B.cmd('status')).links, []);
  } finally {
    for (const s of sockets) s.destroy();
    await listenerM.stop();
    try { keysM.dropPending(pendL.pairId); keysM.dropPending(pendD.pairId); } catch { /* gone */ }
  }
});

// ───────────── 8 ─────────────

test('8. a copied data folder waits for the owner: needs-confirm, never dials; the original still connects; confirmLive makes the copy live and rekeys, then the original\'s old key is refused', { timeout: 150000 }, async () => {
  const A = await startedNode('a8');
  const B = await startedNode('b8');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idOld = await identityOf(B, p.linkId);   // the key of B before anything happens
  const idA = await identityOf(A, p.linkId);
  await B.stop();
  await waitFor('A drops B', async () => !(await liveOf(A, p.linkId)));
  const copyDir = path.join(root, `b8-copy-${++dirCounter}`);
  fs.cpSync(B.dataDir, copyDir, { recursive: true });
  const C = await startedNode('c8', { dataDir: copyDir });
  const st = await C.cmd('status');
  assert.strictEqual(st.net.binding, 'needs-confirm', 'the copy reports binding needs-confirm');
  assert.strictEqual((await C.link(p.linkId)).state, 'needs-confirm', 'its link is needs-confirm');
  assert.deepStrictEqual(st.net.listening, []);
  // never dials A (a dialer that ignored the binding would be connected within a second or two)
  const end = Date.now() + 5000;
  while (Date.now() < end) { assert.strictEqual(await liveOf(A, p.linkId), null, 'A sees no connection from the copy'); await sleep(250); }
  assert.deepStrictEqual(await C.connInfo(), []);
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
  // the original, started again, still connects (copy is still waiting)
  const B2 = await startedNode('b8-again', { dataDir: B.dataDir, port: B.port });
  const back = await waitLive(A, p.linkId);
  await waitLive(B2, p.linkId);
  assert.deepStrictEqual(await C.connInfo(), [], 'the copy still has no connection');
  assert.strictEqual((await C.link(p.linkId)).state, 'needs-confirm');
  // Stop the original so that only the copy holds the key from here on (with both alive they would replace each other on every dial).
  await B2.stop();
  await waitFor('A drops B again', async () => !(await liveOf(A, p.linkId)));
  // confirmLive on the copy
  const r = await C.cmd('confirmLive');
  assert.deepStrictEqual(r.restored, [p.linkId]);
  assert.strictEqual((await C.link(p.linkId)).state, 'active');
  assert.strictEqual((await C.cmd('status')).net.binding, 'ok');
  const first = await waitLive(A, p.linkId);
  assert.notStrictEqual(first.openedAt, back.openedAt);
  // it rekeys on that connection: A offers the new key as peerNext, the copy's key file changed
  const newId = await waitFor('copy has a new key', async () => { const i = await identityOf(C, p.linkId); return i.fpHex !== idOld.fpHex && !i.pin.rekeyDue ? i : null; });
  assert.notStrictEqual(newId.fpHex, idOld.fpHex);
  const pinA = await waitFor('A has the new key as peerNext', async () => { const x = await A.cmd('pins', { linkId: p.linkId }); return x.peerNext === newId.fpHex ? x : null; });
  assert.strictEqual(pinA.peer, idOld.fpHex, 'not promoted yet');
  // the next connection uses the new key and promotes it
  await C.cmd('dropSocket');
  await waitFor('A promotes the new key', async () => { const x = await A.cmd('pins', { linkId: p.linkId }); return x.peer === newId.fpHex && x.peerNext === null ? x : null; });
  const stable = await waitLive(A, p.linkId);
  // the ORIGINAL B's old key is now refused: by a crafted client holding it, and by the restarted original
  const bad = await craft({ port: A.port, servername: idA.route, id: idOld, waitMs: 1500 });
  assert.strictEqual(bad.data.length, 0);
  assert.strictEqual(bad.closed, true);
  const B3 = await startedNode('b8-third', { dataDir: B.dataDir, port: B.port });
  await sleep(3500);
  const after = await liveOf(A, p.linkId);
  assert.ok(after, 'the copy keeps the link');
  assert.strictEqual(after.exporter, stable.exporter, 'the copy\'s connection was not replaced by the old key');
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
  await B3.stop();
});

// ───────────── 9 ─────────────

test('9. expired and not-yet-valid certificates (same key) still connect, on either side', { timeout: 150000 }, async () => {
  const A = await startedNode('a9');
  const B = await startedNode('b9');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idB = await identityOf(B, p.linkId);
  const idA = await identityOf(A, p.linkId);
  await B.stop();
  await waitFor('A drops B', async () => !(await liveOf(A, p.linkId)));
  const tmp = makeDir('certs9');
  const variants = [
    ['expired', '20000101000000Z', '20010101000000Z'],
    ['not yet valid', '20970101000000Z', '20980101000000Z'],
  ];
  let last = null;
  for (const [label, from, to] of variants) {
    const cert = certForKey(tmp, `b-${from}`, idB.key, idB.passphrase, from, to);
    const x = new crypto.X509Certificate(cert);
    const spki = x.publicKey.export({ type: 'spki', format: 'der' });
    assert.strictEqual(sha256(spki).toString('hex'), idB.fpHex, 'a certificate for the SAME key');
    if (label === 'expired') assert.ok(new Date(x.validTo) < new Date(), 'the certificate is expired');
    else assert.ok(new Date(x.validFrom) > new Date(), 'the certificate is not yet valid');
    const B2 = await spawnNode(`b9-${label}`, { dataDir: B.dataDir, port: B.port });   // not started yet
    await B2.cmd('raw', { op: 'writeCert', linkId: p.linkId, cert });
    await B2.start(true);
    const l = await waitLive(A, p.linkId, 20000);
    await waitLive(B2, p.linkId, 5000);
    assert.ok(l, `${label}: connects`);
    assert.strictEqual((await A.link(p.linkId)).state, 'active');
    last = B2;
    await B2.stop();
    await waitFor('A drops B', async () => !(await liveOf(A, p.linkId)));
  }
  // and the other direction: A shows an expired certificate; the dialer checks only the pin
  await A.stop();
  const certA = certForKey(tmp, 'a-expired', idA.key, idA.passphrase, '20000101000000Z', '20010101000000Z');
  assert.strictEqual(sha256(new crypto.X509Certificate(certA).publicKey.export({ type: 'spki', format: 'der' })).toString('hex'), idA.fpHex);
  const A2 = await spawnNode('a9-expired', { dataDir: A.dataDir, port: A.port });
  await A2.cmd('raw', { op: 'writeCert', linkId: p.linkId, cert: certA });
  await A2.start(true);
  const B3 = await startedNode('b9-final', { dataDir: B.dataDir, port: B.port });
  await waitLive(A2, p.linkId, 20000);
  await waitLive(B3, p.linkId, 5000);
  assert.ok(last);
});

// ───────────── 10 ─────────────

test('10. a simultaneous reconnect from the same host does not flag; two live connections from different hosts do', { timeout: 150000 }, async () => {
  const A = await startedNode('a10');
  const B = await startedNode('b10');
  const p = await pair(A, B);
  const first = await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const idB = await identityOf(B, p.linkId);

  // (a) B's socket is reset and it dials again: the link stays active and the connection is a newer one
  await B.cmd('dropSocket');
  const second = await waitFor('A has a newer connection', async () => { const c = await liveOf(A, p.linkId); return c && c.epoch > first.epoch ? c : null; });
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
  await waitLive(B, p.linkId);

  // (b) a second connection with B's key from the SAME host while B's is live (the old one answers its ping): replaced, not flagged.
  // B redials after that and replaces the crafted one in turn; at no moment is the link flagged.
  const same = await craft({ port: A.port, servername: idA.route, id: idB, hold: true, answerPings: true, waitMs: 600 });
  assert.strictEqual(same.connected, true);
  const states = [];
  const end = Date.now() + 7000;
  let sawCrafted = false;
  while (Date.now() < end) {
    states.push((await A.link(p.linkId)).state);
    const c = await liveOf(A, p.linkId);
    if (c && c.exporter === same.exporter) sawCrafted = true;
    await sleep(150);
  }
  assert.ok(sawCrafted || same.closed, 'the crafted connection replaced B\'s (or was replaced again by B\'s redial)');
  assert.ok(states.every((s) => s === 'active'), `never flagged: ${[...new Set(states)].join(',')}`);
  assert.ok(await liveOf(A, p.linkId), 'the link has a live connection');
  same.sock.destroy();

  // (c) two live connections from DIFFERENT hosts: flagged, both closed. Only crafted clients hold the key now.
  await B.stop();
  await waitFor('A drops B', async () => !(await liveOf(A, p.linkId)));
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
  const c1 = await craft({ port: A.port, servername: idA.route, id: idB, hold: true, answerPings: true, waitMs: 500, localAddress: '127.0.0.1' });
  await waitLive(A, p.linkId, 5000);
  const c2 = await craft({ port: A.port, servername: idA.route, id: idB, hold: true, answerPings: true, waitMs: 500, localAddress: '127.0.0.2' });
  assert.strictEqual(c2.connected, true);
  const flagged = await waitFor('link flagged', async () => { const l = await A.link(p.linkId); return l.state === 'flagged' ? l : null; }, 10000);
  assert.ok(flagged.flagged && Array.isArray(flagged.flagged.addresses));
  const addrs = flagged.flagged.addresses.map(String).join(' ');
  assert.ok(addrs.includes('127.0.0.1') && addrs.includes('127.0.0.2'), `both hosts are named: ${addrs}`);
  await waitFor('both closed', async () => c1.sock.destroyed && c2.sock.destroyed, 5000);
  assert.deepStrictEqual(await A.connInfo(), []);
  // a flagged link refuses everything until the owner decides
  const again = await craft({ port: A.port, servername: idA.route, id: idB, waitMs: 1200 });
  assert.strictEqual(again.data.length, 0);
  assert.deepStrictEqual(await A.connInfo(), []);
  assert.strictEqual((await A.link(p.linkId)).state, 'flagged');
  void second;
});

// ───────────── 11 ─────────────

test('11. key replacement on a live connection: A accepts (peerNext), B switches, the next connection promotes the pin, the old key is refused', T, async () => {
  const A = await startedNode('a11');
  const B = await startedNode('b11');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  const idA = await identityOf(A, p.linkId);
  const oldB = await identityOf(B, p.linkId);   // the old key, taken before the replacement
  await B.cmd('rekey', { linkId: p.linkId });
  const newB = await identityOf(B, p.linkId);
  assert.notStrictEqual(newB.fpHex, oldB.fpHex, 'B switched to a new key');
  assert.strictEqual(newB.pin.rekeyDue, false);
  const pinA = await waitFor('A holds peerNext', async () => { const x = await A.cmd('pins', { linkId: p.linkId }); return x.peerNext === newB.fpHex ? x : null; });
  assert.strictEqual(pinA.peer, oldB.fpHex, 'the pin is promoted only by the next connection');
  const before = await liveOf(A, p.linkId);
  // the next connection (B dials with the new key)
  await B.cmd('dropSocket');
  const next = await waitFor('new connection', async () => { const c = await liveOf(A, p.linkId); return c && c.epoch > before.epoch ? c : null; });
  const promoted = await waitFor('A promoted the pin', async () => { const x = await A.cmd('pins', { linkId: p.linkId }); return x.peer === newB.fpHex && x.peerNext === null ? x : null; });
  assert.strictEqual(promoted.peer, newB.fpHex);
  // B's old key is refused afterwards, and B's live connection is not disturbed by the attempt
  const bad = await craft({ port: A.port, servername: idA.route, id: oldB, waitMs: 1500 });
  assert.strictEqual(bad.data.length, 0);
  assert.strictEqual(bad.closed, true);
  const still = await liveOf(A, p.linkId);
  assert.strictEqual(still.epoch, next.epoch);
  assert.strictEqual(still.exporter, next.exporter);
  assert.strictEqual((await A.link(p.linkId)).state, 'active');
});

// ───────────── 12 ─────────────

test('12. off means off: with the switch off in both processes nothing listens and no file is written under <dataDir>/net', T, async () => {
  // (a) fresh folders, switch off
  const A0 = await spawnNode('a12');
  const B0 = await spawnNode('b12');
  await A0.start(false);
  await B0.start(false);
  await A0.cmd('applySettings', { settings: A0.settings(false) });
  assert.strictEqual(await tcpRefused(A0.port), true, 'no port is open');
  assert.deepStrictEqual(await A0.cmd('ls'), [], 'nothing under <dataDir>/net');
  assert.deepStrictEqual(await B0.cmd('ls'), []);
  assert.deepStrictEqual((await A0.cmd('lsData')).map((f) => f.path), ['.auth-key']);
  assert.deepStrictEqual(await A0.cmd('status').then((s) => s.net), { on: false });
  await A0.stop(); await B0.stop();

  // (b) folders that hold a paired link (a listener and a dialer): off again, nothing changes and nothing opens
  const A = await startedNode('a12b');
  const B = await startedNode('b12b');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  await A.stop(); await B.stop();
  const snapA = snapshot(path.join(A.dataDir, 'net'));
  const snapB = snapshot(path.join(B.dataDir, 'net'));
  const lsA = await (async () => { const n = await spawnNode('probe', { dataDir: A.dataDir, port: A.port }); const l = await n.cmd('ls'); await n.stop(); return l; })();
  const A2 = await spawnNode('a12c', { dataDir: A.dataDir, port: A.port });
  const B2 = await spawnNode('b12c', { dataDir: B.dataDir, port: B.port });
  await A2.start(false);
  await B2.start(false);
  await sleep(2500);   // a dialer would have connected by now
  assert.strictEqual(await tcpRefused(A.port), true, 'the link port is closed with the switch off');
  assert.deepStrictEqual(await A2.connInfo(), []);
  assert.deepStrictEqual(await B2.connInfo(), []);
  assert.deepStrictEqual(snapshot(path.join(A.dataDir, 'net')), snapA, 'A wrote nothing');
  assert.deepStrictEqual(snapshot(path.join(B.dataDir, 'net')), snapB, 'B wrote nothing');
  assert.deepStrictEqual(await A2.cmd('ls'), lsA, 'not even a timestamp changed');
  // control: switch A on and the port opens; off again and it closes
  await A2.cmd('applySettings', { settings: A2.settings(true) });
  assert.strictEqual(await tcpRefused(A.port), false, 'control: with the switch on the port is open');
  await A2.cmd('applySettings', { settings: A2.settings(false) });
  assert.strictEqual(await tcpRefused(A.port), true, 'switching off closes it again');
});

// ───────────── the peer removes a link ─────────────

test('removal while connected: B learns it from the CLOSE frame, its link ends as ended-by-peer, nothing of B is deleted and B does not reconnect', async () => {
  // Protects: the other side of a removed link stops dialing/listening for it at once and keeps its records. Breaks if: no CLOSE 'removed' is
  // written before the keys go, the manager does not report it, or the state is not durable.
  const A = await startedNode('a13');
  const B = await startedNode('b13');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  await waitLive(B, p.linkId);
  const lastA = (await A.link(p.linkId)).lastConnectedAt;
  assert.ok(Number.isFinite(lastA) && lastA > 0, 'lastConnectedAt is recorded on connection');
  const filesB = (await B.cmd('ls')).map((f) => f.path);
  assert.ok(filesB.some((f) => f.startsWith(`keys/${p.linkId}`)), 'B holds keys for the link');
  assert.ok(await B.cmd('pins', { linkId: p.linkId }), 'B has a pin');

  // the real removal path: the record turns 'removed' and the change is announced first (the message layer, where there is one,
  // closes its session on that same change), then the removal steps run; B must still receive 'removed', not another close reason
  await A.cmd('removeLink', { linkId: p.linkId });
  { const la = await A.link(p.linkId); assert.ok(!la || la.state === 'removed', `A's link is removed (${la && la.state})`); }
  assert.strictEqual(await A.cmd('pins', { linkId: p.linkId }), null, "A's pin is gone");
  assert.ok(!(await A.cmd('ls')).some((f) => f.path.startsWith(`keys/${p.linkId}`)), "A's key files are gone");

  await waitFor('B link ended-by-peer', async () => { const l = await B.link(p.linkId); return l && l.state === 'ended-by-peer'; }, 8000);
  assert.strictEqual(await liveOf(B, p.linkId), null, 'B has no live connection');
  await sleep(3000);   // a dialer or listener that still wanted the link would be back by now
  assert.strictEqual((await B.link(p.linkId)).state, 'ended-by-peer');
  assert.strictEqual(await liveOf(B, p.linkId), null, 'B did not reconnect');
  assert.strictEqual(await liveOf(A, p.linkId), null);
  const afterB = (await B.cmd('ls')).map((f) => f.path);
  for (const f of filesB.filter((x) => x.startsWith(`keys/${p.linkId}`) || /links|shares/.test(x))) assert.ok(afterB.includes(f), `B still has ${f}`);
  assert.ok(await B.cmd('pins', { linkId: p.linkId }), "B's pin stays");
  assert.ok(await B.link(p.linkId), "B's link record stays");
  await A.stop(); await B.stop();
});

test('removal while NOT connected: nothing is sent, A drops its keys and pin at once, B stays active and simply cannot connect', async () => {
  // Protects: no CLOSE frame is invented for a link with no live connection. Breaks if removal dials the peer or marks it ended.
  const A = await startedNode('a14');
  const B = await startedNode('b14');
  const p = await pair(A, B);
  await waitLive(A, p.linkId);
  await waitLive(B, p.linkId);
  await B.cmd('stop');   // B's connection and network are gone
  await waitFor('A has no connection', async () => !(await liveOf(A, p.linkId)), 8000);
  const t0 = Date.now();
  await A.cmd('removeLink', { linkId: p.linkId });
  assert.ok(Date.now() - t0 < 1500, 'removal does not wait for anybody');
  assert.strictEqual(await A.cmd('pins', { linkId: p.linkId }), null, "A's pin is gone at once");
  assert.ok(!(await A.cmd('ls')).some((f) => f.path.startsWith(`keys/${p.linkId}`)), "A's key files are gone");
  assert.strictEqual((await B.link(p.linkId)).state, 'active', 'B was told nothing');
  await B.start(true);   // B comes back and dials A, which no longer knows the link
  await sleep(3000);
  assert.strictEqual((await B.link(p.linkId)).state, 'active', 'B stays active');
  assert.strictEqual(await liveOf(B, p.linkId), null, 'B cannot connect');
  assert.strictEqual(await liveOf(A, p.linkId), null);
  await A.stop(); await B.stop();
});
