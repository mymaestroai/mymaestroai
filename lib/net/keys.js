'use strict';
// MyMaestroNet key store. Every private key of a link lives here, encrypted (PKCS#8, AES-256-CBC) under a passphrase made from
// the hub's own key file (<dataDir>/.auth-key). Nothing outside this file reads a key file. Made with the system `openssl`
// (execFile, no shell, timeouts); the passphrase goes into the child's environment only, never onto a command line.
// Error messages never hold a file path or key material.
//
// Layout under <dataDir>/net/keys (0700, files 0600):
//   <linkId>/key.pem, cert.pem            current key pair (next.key.pem, next.cert.pem during a replacement)
//   pending/<pairId>/key.pem, cert.pem    keys of a pairing not finished yet
//   pins.json                             { version:1, links:{ [linkId]:{ peer, peerNext, route, rekeyDue } } }
//   binding.json                          { install, home }: whose data folder these keys belong to
// No module-level state: every instance reads the files again on every call.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createIdentity } = require('./identity');

const OPENSSL_TIMEOUT_MS = 15000;
const MAX_OUTPUT = 256 * 1024;
const KEY_DAYS = 36500;
const PASS_ENV = 'MMNET_KEY_PASSPHRASE';
const KEY_CIPHER = '-aes-256-cbc';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ROUTE_RE = /^m[0-9a-f]{32}$/;
const ENC_HEADER = /^-----BEGIN ENCRYPTED PRIVATE KEY-----/;

function keyError(code, message) { const e = new Error(message); e.code = code; return e; }

function run(execFile, exe, args, pass) {
  return new Promise((resolve, reject) => {
    const opts = { timeout: OPENSSL_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, windowsHide: true, encoding: 'buffer', shell: false };
    if (pass) opts.env = { ...process.env, [PASS_ENV]: pass };
    execFile(exe, args, opts, (err, stdout) => {
      if (err) {
        // never put the arguments or the output in the message: they name key files
        const e = new Error(`openssl failed (${err.killed ? 'timed out' : (typeof err.code === 'string' ? err.code : 'error')})`);
        e.code = err.killed ? 'OPENSSL_TIMEOUT' : 'OPENSSL_FAILED';
        return reject(e);
      }
      return resolve(stdout);
    });
  });
}

function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function eraseFile(file) {
  try { fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size), { mode: 0o600 }); } catch (e) { if (e.code === 'ENOENT') return; }
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

const spkiOf = (pemOrKey) => crypto.createPublicKey(pemOrKey).export({ type: 'spki', format: 'der' });
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

function createKeys({ dataDir, hubKeyFile, openssl = 'openssl', execFile = childProcess.execFile, identity, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('keys: dataDir must be an absolute path');
  void now;
  const ident = identity || createIdentity({ dataDir });
  const hubKey = hubKeyFile || path.join(dataDir, '.auth-key');
  const root = path.join(dataDir, 'net', 'keys');
  const pinsFile = path.join(root, 'pins.json');
  const bindingFile = path.join(root, 'binding.json');
  const passArg = ['env', PASS_ENV].join(':');   // "env:NAME": read from the environment of the openssl process

  /** The passphrase of every key file: HKDF-SHA-256 of the hub key file. Refuses (NO_HUB_KEY) without it; never makes it. */
  function passphrase() {
    let raw;
    try { raw = fs.readFileSync(hubKey); } catch { throw keyError('NO_HUB_KEY', 'The hub key file is missing, so the link keys cannot be opened.'); }
    const text = Buffer.from(raw.toString('utf8').trim(), 'utf8');
    if (text.length < 16) throw keyError('NO_HUB_KEY', 'The hub key file is empty or too short, so the link keys cannot be opened.');
    return Buffer.from(crypto.hkdfSync('sha256', text, Buffer.alloc(0), Buffer.from('mymaestronet link keys v1', 'ascii'), 32)).toString('hex');
  }

  const ssl = (args, pass) => run(execFile, openssl, args, pass);
  const checkId = (id) => { if (typeof id !== 'string' || !ID_RE.test(id)) throw keyError('BAD_ID', 'Not a valid id.'); return id; };
  const linkDir = (linkId) => path.join(root, checkId(linkId));
  const pendingDir = (pairId) => path.join(root, 'pending', checkId(pairId));
  function ensureDir(d) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(d, 0o700); } catch { /* not ours to change */ }
  }
  function ensureRoot() { ensureDir(root); }

  const isEncrypted = (pem) => ENC_HEADER.test(pem.trimStart()) && !/BEGIN (EC |RSA )?PRIVATE KEY/.test(pem);
  function readFileOrThrow(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { throw keyError('NO_KEY', 'There is no key for this link.'); }
  }
  /** Reads a key file, refuses an unencrypted one, opens it (a wrong hub key gives KEY_SECRET_WRONG). */
  function loadKey(file, pass) {
    const pem = readFileOrThrow(file);
    if (!isEncrypted(pem)) throw keyError('KEY_NOT_ENCRYPTED', 'A key file is not encrypted. It is refused.');
    let priv;
    try { priv = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: pass }); }
    catch { throw keyError('KEY_SECRET_WRONG', 'The hub key does not open the link keys on disk.'); }
    return { pem, priv };
  }
  function loadPair(dir, prefix) {
    const pass = passphrase();
    const { pem, priv } = loadKey(path.join(dir, `${prefix}key.pem`), pass);
    const cert = readFileOrThrow(path.join(dir, `${prefix}cert.pem`));
    let spki;
    try { spki = spkiOf(cert); } catch { throw keyError('BAD_CERT', 'A certificate file is not readable.'); }
    if (Buffer.compare(spki, spkiOf(priv)) !== 0) throw keyError('KEY_MISMATCH', 'The certificate does not match its key.');
    return { key: pem, cert, passphrase: pass, priv, spki };
  }

  /** Makes an encrypted P-256 key and its self-signed certificate in `dir` as <prefix>key.pem, <prefix>cert.pem. */
  async function makePair(dir, prefix) {
    const pass = passphrase();
    ensureDir(dir);
    const keyFile = path.join(dir, `${prefix}key.pem`);
    const certFile = path.join(dir, `${prefix}cert.pem`);
    const tmpCert = path.join(dir, `${prefix}cert.${crypto.randomBytes(6).toString('hex')}.tmp`);
    eraseFile(keyFile); eraseFile(certFile);
    try {
      const out = await ssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-pkeyopt', 'ec_param_enc:named_curve', KEY_CIPHER, '-pass', passArg], pass);
      const pem = out.toString('utf8');
      if (!isEncrypted(pem)) throw keyError('OPENSSL_FAILED', 'openssl did not encrypt the key.');
      let priv;
      try { priv = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: pass }); } catch { throw keyError('OPENSSL_FAILED', 'openssl made a key that cannot be opened.'); }
      if (priv.asymmetricKeyType !== 'ec' || !priv.asymmetricKeyDetails || priv.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw keyError('OPENSSL_FAILED', 'openssl did not make a P-256 key.');
      writePrivate(keyFile, pem);
      await ssl(['req', '-x509', '-new', '-key', keyFile, '-passin', passArg, '-subj', '/CN=MyMaestroNet link', '-days', String(KEY_DAYS), '-sha256',
        '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'keyUsage=critical,digitalSignature', '-out', tmpCert], pass);
      const cert = fs.readFileSync(tmpCert, 'utf8');
      if (Buffer.compare(spkiOf(cert), spkiOf(priv)) !== 0) throw keyError('OPENSSL_FAILED', 'openssl made a certificate for another key.');
      writePrivate(certFile, cert);
      return spkiOf(priv);
    } catch (e) {
      eraseFile(keyFile); eraseFile(certFile);
      throw e;
    } finally { eraseFile(tmpCert); }
  }

  function eraseDir(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const f = path.join(dir, n);
      let st; try { st = fs.lstatSync(f); } catch { continue; }
      if (st.isDirectory()) eraseDir(f); else eraseFile(f);
    }
    try { fs.rmdirSync(dir); } catch { /* not empty or gone */ }
  }

  // ── pending pairing keys ──
  async function newPending() {
    passphrase();   // nothing is made or created without the hub key
    ensureRoot();
    const pairId = `p${crypto.randomBytes(12).toString('hex')}`;
    const dir = pendingDir(pairId);
    try { const spki = await makePair(dir, ''); return { pairId, spki, fp: sha256(spki) }; }
    catch (e) { eraseDir(dir); throw e; }
  }
  function pendingTls(pairId) {
    const p = loadPair(pendingDir(pairId), '');
    return { key: p.key, cert: p.cert, passphrase: p.passphrase };
  }
  function dropPending(pairId) { eraseDir(pendingDir(pairId)); }

  // ── pins ──
  function readPins() {
    let text;
    try { text = fs.readFileSync(pinsFile, 'utf8'); } catch { return { version: 1, links: {} }; }
    try { const j = JSON.parse(text); if (j && typeof j === 'object' && j.links && typeof j.links === 'object') return { version: 1, links: j.links }; } catch { /* below */ }
    throw keyError('PINS_CORRUPT', 'The pins file is damaged.');
  }
  function writePins(p) { ensureRoot(); writePrivate(pinsFile, JSON.stringify({ version: 1, links: p.links }, null, 2)); }
  const copyPin = (r) => ({ peer: r.peer, peerNext: r.peerNext || null, route: r.route, rekeyDue: !!r.rekeyDue });

  function setPin(linkId, { peer, route } = {}) {
    checkId(linkId);
    if (typeof peer !== 'string' || !HEX64.test(peer)) throw keyError('BAD_PIN', 'The peer pin must be 64 lowercase hex characters.');
    if (typeof route !== 'string' || !ROUTE_RE.test(route)) throw keyError('BAD_PIN', 'The route must be m and 32 lowercase hex characters.');
    const pins = readPins();
    const old = pins.links[linkId];
    pins.links[linkId] = { peer, peerNext: null, route, rekeyDue: old ? !!old.rekeyDue : false };
    writePins(pins);
    return copyPin(pins.links[linkId]);
  }
  function pin(linkId) {
    const r = readPins().links[checkId(linkId)];
    return r ? copyPin(r) : null;
  }
  function offerPeerNext(linkId, hex) {
    if (typeof hex !== 'string' || !HEX64.test(hex)) throw keyError('BAD_PIN', 'The pin must be 64 lowercase hex characters.');
    const pins = readPins();
    const r = pins.links[checkId(linkId)];
    if (!r) throw keyError('NO_PIN', 'There is no pin for this link.');
    r.peerNext = hex;
    writePins(pins);
    return true;
  }
  function promotePeerNext(linkId) {
    const pins = readPins();
    const r = pins.links[checkId(linkId)];
    if (!r || !r.peerNext) return false;
    r.peer = r.peerNext;
    r.peerNext = null;
    writePins(pins);
    return true;
  }
  function linkForRoute(route) {
    if (typeof route !== 'string' || !ROUTE_RE.test(route)) return null;
    const links = readPins().links;
    for (const id of Object.keys(links)) if (links[id] && links[id].route === route) return id;
    return null;
  }
  function setRekeyDue(linkId, due) {
    const pins = readPins();
    const r = pins.links[checkId(linkId)];
    if (!r) return false;
    r.rekeyDue = !!due;
    writePins(pins);
    return true;
  }

  // ── binding ──
  function readBinding() {
    try { const j = JSON.parse(fs.readFileSync(bindingFile, 'utf8')); if (j && typeof j.install === 'string' && typeof j.home === 'string') return j; } catch { /* none */ }
    return null;
  }
  function writeBinding() {
    const cur = ident.current();
    ensureRoot();
    writePrivate(bindingFile, JSON.stringify({ install: cur.install, home: cur.home }));
  }
  function linkIdsWithKeys() {
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
    return names.filter((d) => d.isDirectory() && d.name !== 'pending' && ID_RE.test(d.name) && fs.existsSync(path.join(root, d.name, 'key.pem'))).map((d) => d.name).sort();
  }
  function bindingState() {
    const b = readBinding();
    if (!b) return linkIdsWithKeys().length === 0 && !fs.existsSync(bindingFile) ? 'none' : 'needs-confirm';
    let cur;
    try { cur = ident.current(); } catch { return 'needs-confirm'; }
    return b.install === cur.install && b.home === cur.home ? 'ok' : 'needs-confirm';
  }

  // ── link keys ──
  function adoptPending(pairId, linkId) {
    const from = pendingDir(pairId);
    const to = linkDir(linkId);
    if (!fs.existsSync(path.join(from, 'key.pem')) || !fs.existsSync(path.join(from, 'cert.pem'))) throw keyError('NO_KEY', 'There is no pending key for this pairing.');
    if (fs.existsSync(path.join(to, 'key.pem'))) throw keyError('LINK_EXISTS', 'This link already has a key.');
    if (!readBinding() && linkIdsWithKeys().length === 0) writeBinding();   // the first key of this install binds it
    ensureDir(to);
    fs.renameSync(path.join(from, 'key.pem'), path.join(to, 'key.pem'));
    fs.renameSync(path.join(from, 'cert.pem'), path.join(to, 'cert.pem'));
    eraseDir(from);
    return true;
  }
  function tls(linkId) {
    const p = loadPair(linkDir(linkId), '');
    return { key: p.key, cert: p.cert, passphrase: p.passphrase };
  }
  function spki(linkId) { return loadPair(linkDir(linkId), '').spki; }
  function fp(linkId) { return sha256(spki(linkId)); }

  // ── replacement ──
  async function beginReplace(linkId) {
    const dir = linkDir(linkId);
    loadPair(dir, '');   // there must be a current pair
    return { spki: await makePair(dir, 'next.') };
  }
  function signWith(linkId, which, data) {
    if (which !== 'current' && which !== 'next') throw keyError('BAD_ARG', 'which must be current or next.');
    const { priv } = loadKey(path.join(linkDir(linkId), which === 'next' ? 'next.key.pem' : 'key.pem'), passphrase());
    return crypto.sign('sha256', Buffer.from(data), priv);   // ECDSA, DER
  }
  function finishReplace(linkId) {
    const dir = linkDir(linkId);
    loadPair(dir, 'next.');   // refuses a next pair that is not whole
    const old = path.join(dir, 'key.pem.old');
    try { fs.linkSync(path.join(dir, 'key.pem'), old); } catch { /* no old key */ }
    fs.renameSync(path.join(dir, 'next.cert.pem'), path.join(dir, 'cert.pem'));
    fs.renameSync(path.join(dir, 'next.key.pem'), path.join(dir, 'key.pem'));
    eraseFile(old);   // the old key's file is overwritten with zeros, then removed
    setRekeyDue(linkId, false);
    return true;
  }
  function abortReplace(linkId) {
    const dir = linkDir(linkId);
    eraseFile(path.join(dir, 'next.key.pem'));
    eraseFile(path.join(dir, 'next.cert.pem'));
    return true;
  }
  function dropLink(linkId) {
    eraseDir(linkDir(linkId));
    const pins = readPins();
    if (pins.links[linkId]) { delete pins.links[linkId]; writePins(pins); }
    return true;
  }

  /** The owner confirms this is the live copy: every link with a pin is marked for rekeying (the replacement happens on the next live connection), then the binding is rewritten. */
  async function confirmLive() {
    const ids = linkIdsWithKeys();
    for (const id of ids) setRekeyDue(id, true);   // false (nothing written) for a link without a pin
    writeBinding();
    return ids;
  }

  return {
    newPending, pendingTls, adoptPending, dropPending,
    tls, spki, fp,
    beginReplace, signWith, finishReplace, abortReplace,
    setPin, pin, offerPeerNext, promotePeerNext, linkForRoute, dropLink,
    bindingState, confirmLive,
  };
}

module.exports = { createKeys };
