'use strict';
// A MyMaestroNet node in its own process, for test/net-two-process.test.js. Started with child_process.fork and controlled over IPC.
//   env MMNET_NODE = JSON { dataDir, hubKeyFile?, selfName? }; env MMNET_TEST_RAW=1 is needed before the 'raw' command answers.
//   A request is { id, cmd, ...args }; the answer is { id, ok:true, result } or { id, ok:false, error }.
// This file lives only under test/. It never changes anything under lib/.

const path = require('node:path');
const fs = require('node:fs');
const tls = require('node:tls');

const LIB = path.join(__dirname, '..', '..', 'lib', 'net');
const cfg = JSON.parse(process.env.MMNET_NODE || '{}');
const dataDir = cfg.dataDir;
if (!dataDir || !path.isAbsolute(dataDir)) { console.error('net-node: MMNET_NODE.dataDir is required'); process.exit(2); }
const hubKeyFile = cfg.hubKeyFile || path.join(dataDir, '.auth-key');

// The link records live in <dataDir>/net, set before anything else is built.
require(path.join(LIB, 'shares')).setDirForTests(path.join(dataDir, 'net'));

const { createNet } = require(path.join(LIB, 'index'));
const { createKeys } = require(path.join(LIB, 'keys'));
const { createLinks } = require(path.join(LIB, 'links'));

// every outgoing TLS socket of this process (the dialer's), so a test can reset one
const outgoing = [];
const origConnect = tls.connect;
tls.connect = function patchedConnect(...a) { const s = origConnect.apply(this, a); outgoing.push(s); return s; };

let settings = { net: { enabled: false, listen: [] } };
const net = createNet({
  dataDir,
  hubKeyFile,
  getSettings: () => settings,
  isOn: () => !!(settings.net && settings.net.enabled === true),
  log: () => {},
  onActivate: async () => {},
  selfName: cfg.selfName || 'node',
});
// Read-only views on the same files (both modules keep no state in memory).
const keys = createKeys({ dataDir, hubKeyFile });
const links = createLinks({ dataDir });

// APP bytes received per link, kept per connection
const inbox = new Map();   // linkId -> { conn, chunks: Buffer[] }
net.connections.on('connection', (conn) => {
  const rec = { conn, chunks: [] };
  inbox.set(conn.linkId, rec);
  conn.stream.on('data', (d) => rec.chunks.push(Buffer.from(d)));
  conn.stream.on('error', () => {});
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wire = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

function requireRaw() {
  if (process.env.MMNET_TEST_RAW !== '1') throw new Error('raw access needs MMNET_TEST_RAW=1');
}

function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { out.push({ path: `${r}/`, size: 0 }); walk(f, r); }
      else { let st = null; try { st = fs.statSync(f); } catch { /* gone */ } out.push({ path: r, size: st ? st.size : -1, mtimeMs: st ? st.mtimeMs : 0 }); }
    }
  };
  walk(dir, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const commands = {
  async start(a) { if (a.settings) settings = a.settings; await net.start(); return true; },
  async stop() { await net.stop(); return true; },
  async applySettings(a) { if (a.settings) settings = a.settings; await net.applySettings(); return true; },
  async status() { return wire({ net: net.status(), links: links.list() }); },
  async open(a) { return wire(await net.pairing.open(a.args)); },
  async redeem(a) { return wire(await net.pairing.redeem(a.args)); },
  async confirm() { const st = net.pairing.status(); return wire(await net.pairing.confirm({ exchangeId: st.exchangeId, fingerprint: st.fingerprint })); },
  async cancel() { return wire(await net.pairing.cancel()); },
  async pairStatus() { return wire(net.pairing.status()); },
  async confirmLive() { return wire(await net.confirmLive()); },
  async rekey(a) { return wire(await net.rekey(a.linkId)); },
  async connInfo() {
    return wire(net.connections.list().map((c) => {
      const conn = net.connections.get(c.linkId);
      return { ...c, exporter: conn ? conn.exporter.toString('hex') : null };
    }));
  },
  async appWrite(a) {
    const conn = net.connections.get(a.linkId);
    if (!conn) throw new Error('no live connection');
    await new Promise((res, rej) => conn.stream.write(Buffer.from(a.text, 'utf8'), (e) => (e ? rej(e) : res())));
    return true;
  },
  // what has arrived on the link's current connection so far (utf8); waits until at least `min` bytes or `timeoutMs`
  async appRead(a) {
    const end = Date.now() + (a.timeoutMs || 3000);
    const min = a.min || 1;
    for (;;) {
      const rec = inbox.get(a.linkId);
      const text = rec ? Buffer.concat(rec.chunks).toString('utf8') : '';
      if (Buffer.byteLength(text) >= min || Date.now() >= end) return text;
      await sleep(20);
    }
  },
  async pins(a) { return wire(keys.pin(a.linkId)); },
  async dropSocket() {
    // drops the newest open outgoing socket of this process (destroy: no CLOSE frame; a TLSSocket cannot resetAndDestroy)
    for (let i = outgoing.length - 1; i >= 0; i--) {
      const s = outgoing[i];
      if (!s.destroyed) { s.destroy(); return true; }
    }
    return false;
  },
  // the core's part of removing a link (net.removeLinkCore): the live connection is told 'removed', then the keys and the pin go
  async removeCore(a) { return wire(await net.removeLinkCore(a.linkId)); },
  // the whole removal as the Links page runs it: shares.removeLink (the record turns 'removed' and the change is announced), then the
  // removal steps in their fixed order, with the core's 'connection' step registered on this node's instance
  async removeLink(a) {
    const removal = require(path.join(LIB, 'removal'));
    removal.setDirForTests(path.join(dataDir, 'net'));
    require(path.join(LIB, 'index')).registerCoreRemoval(net, removal);
    return wire(await require(path.join(LIB, 'shares')).removeLink(a.linkId));
  },
  async closeConn(a) { const c = net.connections.get(a.linkId); if (c) c.close('test'); return !!c; },
  async ls() { return wire(listFiles(path.join(dataDir, 'net'))); },
  async lsData() { return wire(listFiles(dataDir)); },
  // test-mode key access: { op:'tls'|'pins'|'writeCert', linkId, cert }
  async raw(a) {
    requireRaw();
    if (a.op === 'tls') {
      const t = keys.tls(a.linkId);
      const spki = keys.spki(a.linkId);
      return wire({ key: t.key, cert: t.cert, passphrase: t.passphrase, spkiHex: spki.toString('hex'), fpHex: keys.fp(a.linkId).toString('hex'), pin: keys.pin(a.linkId) });
    }
    if (a.op === 'writeCert') {
      // the pair file holds the key block first, then the certificate: keep the key block, swap the certificate
      const file = path.join(dataDir, 'net', 'keys', a.linkId, 'pair.pem');
      const old = fs.readFileSync(file, 'utf8');
      const keyBlock = /-----BEGIN ENCRYPTED PRIVATE KEY-----[\s\S]*?-----END ENCRYPTED PRIVATE KEY-----\r?\n?/.exec(old)[0];
      fs.writeFileSync(file, (keyBlock.endsWith('\n') ? keyBlock : `${keyBlock}\n`) + a.cert, { mode: 0o600 });
      return true;
    }
    if (a.op === 'bindingState') return keys.bindingState();
    throw new Error('unknown raw op');
  },
  async exit() { try { await net.stop(); } catch { /* going anyway */ } setTimeout(() => process.exit(0), 20); return true; },
};

process.on('message', (m) => {
  if (!m || typeof m !== 'object' || typeof m.id !== 'number') return;
  const fn = commands[m.cmd];
  if (!fn) { process.send({ id: m.id, ok: false, error: `unknown command ${m.cmd}` }); return; }
  Promise.resolve().then(() => fn(m)).then(
    (result) => process.send({ id: m.id, ok: true, result: result === undefined ? null : result }),
    (e) => { console.error(`net-node ${cfg.selfName || ''}: ${m.cmd} failed:`, e && e.stack); process.send({ id: m.id, ok: false, error: String((e && e.message) || e), code: e && e.code }); },
  );
});
process.on('disconnect', () => { try { net.stop().catch(() => {}); } catch { /* ignore */ } setTimeout(() => process.exit(0), 50); });
process.on('uncaughtException', (e) => { console.error('net-node uncaught', e && e.stack); });
process.on('unhandledRejection', (e) => { console.error('net-node unhandled', e && e.stack); });
if (process.send) process.send({ ready: true, pid: process.pid });
