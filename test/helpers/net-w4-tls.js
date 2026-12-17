'use strict';
// Test helper for the MyMaestroNet listener and dialer tests: P-256 keys and self-signed certificates made with the system openssl,
// small fakes for keys / links / manager, and a raw TLS client that records what happened.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const spkiOfCert = (certPem) => crypto.createPublicKey(certPem).export({ type: 'spki', format: 'der' });

function tmpDir(prefix = 'mmnet-w4-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

const openssl = (args, opts = {}) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });

/**
 * A P-256 key and a self-signed certificate: { key, cert, fp (hex sha256 of the DER SPKI) }.
 * notBefore / notAfter (openssl format YYMMDDHHMMSSZ or YYYYMMDDHHMMSSZ) make a certificate with those dates, with `openssl ca -selfsign`.
 */
function makeIdentity(dir, name, { notBefore = null, notAfter = null, cn = 'MyMaestroNet link' } = {}) {
  const keyFile = path.join(dir, `${name}.key.pem`);
  const certFile = path.join(dir, `${name}.cert.pem`);
  openssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', keyFile]);
  if (!notBefore && !notAfter) {
    openssl(['req', '-x509', '-new', '-key', keyFile, '-subj', `/CN=${cn}`, '-days', '30', '-sha256', '-out', certFile]);
  } else {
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
      '[dn]', `CN = ${cn}`, '',
    ].join('\n'));
    const csr = path.join(caDir, 'req.pem');
    openssl(['req', '-new', '-config', conf, '-key', keyFile, '-out', csr]);
    openssl(['ca', '-batch', '-selfsign', '-config', conf, '-in', csr, '-keyfile', keyFile, '-out', certFile, '-notext',
      '-startdate', notBefore || '20000101000000Z', '-enddate', notAfter || '20990101000000Z']);
  }
  const key = fs.readFileSync(keyFile, 'utf8');
  const cert = fs.readFileSync(certFile, 'utf8');
  return { key, cert, fp: sha(spkiOfCert(cert)) };
}

/** Fake keys: links = { [linkId]: { id, identity (server side key), route, peer (hex), peerNext (hex|null) } }. */
function fakeKeys(opts = {}) {
  const k = { binding: 'ok', links: {}, pending: {}, ...opts };
  return Object.assign(k, {
    bindingState: () => k.binding,
    linkForRoute: (route) => { for (const [id, l] of Object.entries(k.links)) if (l.route === route) return id; return null; },
    tls: (id) => { const l = k.links[id]; if (!l) throw new Error('no key'); return { key: l.identity.key, cert: l.identity.cert, passphrase: undefined }; },
    pin: (id) => { const l = k.links[id]; return l ? { peer: l.peer, peerNext: l.peerNext || null, route: l.route, rekeyDue: false } : null; },
    pendingTls: (pairId) => { const p = k.pending[pairId]; if (!p) throw new Error('no pending key'); return { key: p.key, cert: p.cert, passphrase: undefined }; },
  });
}

function fakeLinks(list) {
  const l = new EventEmitter();
  l.records = list;
  l.list = () => l.records.slice();
  l.get = (id) => l.records.find((r) => r.id === id) || null;
  return l;
}

function fakeManager() {
  const m = new EventEmitter();
  m.adopted = [];
  m.live = new Map();
  m.adopt = (socket, info) => {
    m.adopted.push({ socket, ...info });
    const conn = { socket };
    m.live.set(info.linkId, conn);
    socket.once('close', () => { if (m.live.get(info.linkId) === conn) m.live.delete(info.linkId); });
    m.emit('adopt', info);
  };
  m.get = (id) => m.live.get(id) || null;
  return m;
}

/**
 * A raw TLS client. Resolves { connected, error, data (Buffer of application data received), closed, reused, protocol, alpn, sock }
 * once the socket has closed (or after waitMs). opts: port, servername, identity, alpn, maxVersion, session, host, waitMs, keepOpen.
 */
function rawClient({ port, host = '127.0.0.1', servername, identity, alpn = ['mmnet/1'], maxVersion, minVersion, session, waitMs = 3000, keepOpen = false }) {
  return new Promise((resolve) => {
    const out = { connected: false, error: null, data: Buffer.alloc(0), closed: false, reused: false, protocol: null, alpn: null, sock: null, session: null };
    const sock = tls.connect({
      host, port, servername, ALPNProtocols: alpn, rejectUnauthorized: false, checkServerIdentity: () => undefined,
      ...(identity ? { key: identity.key, cert: identity.cert } : {}),
      ...(maxVersion ? { maxVersion } : {}), ...(minVersion ? { minVersion } : {}), ...(session ? { session } : {}),
    });
    out.sock = sock;
    let finished = false;
    const done = () => { if (finished) return; finished = true; clearTimeout(timer); if (!keepOpen) sock.destroy(); resolve(out); };
    const timer = setTimeout(done, waitMs);
    sock.on('session', (s) => { out.session = s; });
    sock.on('secureConnect', () => {
      out.connected = true; out.reused = sock.isSessionReused(); out.protocol = sock.getProtocol(); out.alpn = sock.alpnProtocol;
      if (keepOpen) setTimeout(done, 150);   // a kept-open socket is handed back shortly after the handshake (tickets arrive by then)
    });
    sock.on('data', (d) => { out.data = Buffer.concat([out.data, d]); });
    sock.on('error', (e) => { out.error = e; });
    sock.on('close', () => { out.closed = true; done(); });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000, step = 10) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(step); }
  return !!(await fn());
}

module.exports = { sha, spkiOfCert, tmpDir, makeIdentity, fakeKeys, fakeLinks, fakeManager, rawClient, wait, until };
