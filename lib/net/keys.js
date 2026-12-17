'use strict';
// MyMaestroNet key store. Every private key of a link lives here, encrypted (PKCS#8, AES-256-CBC) under a passphrase made from
// the hub's own key file (<dataDir>/.auth-key). Nothing outside this file reads a key file. Keys and their self-signed
// certificates are made in-process (node:crypto and lib/net/selfcert.js): no child process, no temporary key file.
// Error messages never hold a file path or key material.
//
// Layout under <dataDir>/net/keys (0700, files 0600):
//   <linkId>/pair.pem                     current key pair: the encrypted private key PEM, then the certificate PEM, in ONE file
//                                         (next.pair.pem during a replacement; finishing it is one rename over pair.pem)
//   pending/<pairId>/pair.pem             keys of a pairing not finished yet
//   pins.json                             { version:1, links:{ [linkId]:{ peer, peerNext, route, rekeyDue } } }
//   binding.json                          { install, home, machine }: whose data folder, on which machine, these keys belong to
// No module-level state: every instance reads the files again on every call.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { selfSignedCert } = require('./selfcert');
const { createIdentity } = require('./identity');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ROUTE_RE = /^m[0-9a-f]{32}$/;
const ENC_HEADER = /^-----BEGIN ENCRYPTED PRIVATE KEY-----/;
const KEY_BLOCK = /-----BEGIN ENCRYPTED PRIVATE KEY-----[\s\S]*?-----END ENCRYPTED PRIVATE KEY-----\r?\n?/;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\r?\n?/;

function keyError(code, message) { const e = new Error(message); e.code = code; return e; }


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

// ensureHubKey: optional; called when the hub key file is missing (the hub passes lib/auth's getAuthKey, which makes it the way
// the accounts code always does). Without it a missing file is refused (NO_HUB_KEY); this file never writes the hub key itself.
function createKeys({ dataDir, hubKeyFile, identity, now = Date.now, ensureHubKey = null } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('keys: dataDir must be an absolute path');
  void now;
  const ident = identity || createIdentity({ dataDir });
  const hubKey = hubKeyFile || path.join(dataDir, '.auth-key');
  const root = path.join(dataDir, 'net', 'keys');
  const pinsFile = path.join(root, 'pins.json');
  const bindingFile = path.join(root, 'binding.json');

  /** The passphrase of every key file: HKDF-SHA-256 of the hub key file. Refuses (NO_HUB_KEY) without it; never makes it. */
  function passphrase() {
    let raw;
    try { raw = fs.readFileSync(hubKey); } catch {
      if (typeof ensureHubKey === 'function') { try { ensureHubKey(); raw = fs.readFileSync(hubKey); } catch { raw = null; } }
      if (!raw) throw keyError('NO_HUB_KEY', 'The hub key file is missing, so the link keys cannot be opened.');
    }
    const text = Buffer.from(raw.toString('utf8').trim(), 'utf8');
    if (text.length < 16) throw keyError('NO_HUB_KEY', 'The hub key file is empty or too short, so the link keys cannot be opened.');
    return Buffer.from(crypto.hkdfSync('sha256', text, Buffer.alloc(0), Buffer.from('mymaestronet link keys v1', 'ascii'), 32)).toString('hex');
  }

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
  /** Reads a pair file (key PEM, then certificate PEM), refuses an unencrypted key, opens the key (a wrong hub key gives KEY_SECRET_WRONG). */
  function loadKey(file, pass) {
    const whole = readFileOrThrow(file);
    if (!isEncrypted(whole)) throw keyError('KEY_NOT_ENCRYPTED', 'A key file is not encrypted. It is refused.');
    const m = KEY_BLOCK.exec(whole);
    if (!m) throw keyError('KEY_NOT_ENCRYPTED', 'A key file is not encrypted. It is refused.');
    const pem = m[0].endsWith('\n') ? m[0] : m[0] + '\n';
    let priv;
    try { priv = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: pass }); }
    catch { throw keyError('KEY_SECRET_WRONG', 'The hub key does not open the link keys on disk.'); }
    const cm = CERT_BLOCK.exec(whole);
    return { pem, priv, cert: cm ? cm[0] : null };
  }
  function loadPair(dir, prefix) {
    const pass = passphrase();
    const { pem, priv, cert } = loadKey(path.join(dir, `${prefix}pair.pem`), pass);
    if (!cert) throw keyError('BAD_CERT', 'A certificate file is not readable.');
    let spki;
    try { spki = spkiOf(cert); } catch { throw keyError('BAD_CERT', 'A certificate file is not readable.'); }
    if (Buffer.compare(spki, spkiOf(priv)) !== 0) throw keyError('KEY_MISMATCH', 'The certificate does not match its key.');
    return { key: pem, cert, passphrase: pass, priv, spki };
  }

  /** Makes an encrypted P-256 key and its self-signed certificate in `dir` as ONE file <prefix>pair.pem (key PEM, then certificate PEM), written with one atomic rename. */
  async function makePair(dir, prefix) {
    const pass = passphrase();
    ensureDir(dir);
    const pairFile = path.join(dir, `${prefix}pair.pem`);
    eraseFile(pairFile);
    try {
      // in-process: no child process, no temporary file with key material
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass });
      if (!isEncrypted(pem)) throw keyError('KEY_FAILED', 'The key could not be written encrypted.');
      const cert = selfSignedCert(privateKey);
      if (Buffer.compare(spkiOf(cert), spkiOf(privateKey)) !== 0) throw keyError('KEY_FAILED', 'The certificate is for another key.');
      const keyText = pem.endsWith('\n') ? pem : pem + '\n';
      writePrivate(pairFile, keyText + cert);   // the key and its certificate appear together, in one rename
      return spkiOf(privateKey);
    } catch (e) {
      eraseFile(pairFile);
      if (e && e.code) throw e;
      throw keyError('KEY_FAILED', 'The link key could not be made.');
    }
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
    writePrivate(bindingFile, JSON.stringify({ install: cur.install, home: cur.home, machine: cur.machine }));
  }
  function linkIdsWithKeys() {
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
    return names.filter((d) => d.isDirectory() && d.name !== 'pending' && ID_RE.test(d.name) && fs.existsSync(path.join(root, d.name, 'pair.pem'))).map((d) => d.name).sort();
  }
  function bindingState() {
    const b = readBinding();
    if (!b) return linkIdsWithKeys().length === 0 && !fs.existsSync(bindingFile) ? 'none' : 'needs-confirm';
    let cur;
    try { cur = ident.current(); } catch { return 'needs-confirm'; }
    // an old file without `machine` never equals the current machine: it needs the owner's confirmation
    if (cur.machine === 'none') return 'needs-confirm'; // no machine id at all: fail closed
    return b.install === cur.install && b.home === cur.home && typeof b.machine === 'string' && b.machine === cur.machine ? 'ok' : 'needs-confirm';
  }

  // ── link keys ──
  function adoptPending(pairId, linkId) {
    const from = pendingDir(pairId);
    const to = linkDir(linkId);
    if (!fs.existsSync(path.join(from, 'pair.pem'))) throw keyError('NO_KEY', 'There is no pending key for this pairing.');
    if (fs.existsSync(path.join(to, 'pair.pem'))) throw keyError('LINK_EXISTS', 'This link already has a key.');
    if (!readBinding() && linkIdsWithKeys().length === 0) writeBinding();   // the first key of this install binds it
    ensureDir(to);
    fs.renameSync(path.join(from, 'pair.pem'), path.join(to, 'pair.pem'));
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
    const { priv } = loadKey(path.join(linkDir(linkId), which === 'next' ? 'next.pair.pem' : 'pair.pem'), passphrase());
    return crypto.sign('sha256', Buffer.from(data), priv);   // ECDSA, DER
  }
  function finishReplace(linkId) {
    const dir = linkDir(linkId);
    loadPair(dir, 'next.');   // refuses a next pair that is not whole
    const old = path.join(dir, 'pair.pem.old');
    try { fs.unlinkSync(old); } catch { /* none left from a crash */ }
    try { fs.linkSync(path.join(dir, 'pair.pem'), old); } catch { /* no old key */ }
    fs.renameSync(path.join(dir, 'next.pair.pem'), path.join(dir, 'pair.pem'));   // the one step that switches the pair
    eraseFile(old);   // the old pair's file is overwritten with zeros, then removed
    setRekeyDue(linkId, false);
    return true;
  }
  function abortReplace(linkId) {
    const dir = linkDir(linkId);
    eraseFile(path.join(dir, 'next.pair.pem'));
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
