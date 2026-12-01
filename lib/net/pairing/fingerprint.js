'use strict';
// Key fingerprints for MyMaestroNet links: SHA-256 over the DER SubjectPublicKeyInfo. Pinning and the exchange use all
// 256 bits; the person compares the first 140 bits, shown as 28 Crockford base32 characters in 7 groups of 4.

const crypto = require('node:crypto');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const LINK_FP_LABEL = 'mymaestronet-link-fp-v1';

function spkiFingerprint(derSpki) {
  if (!(derSpki instanceof Uint8Array) || derSpki.length === 0) throw new TypeError('fingerprint: DER bytes required');
  return crypto.createHash('sha256').update(derSpki).digest();
}

function displayFingerprint(fp) {
  if (!(fp instanceof Uint8Array) || fp.length !== 32) throw new TypeError('fingerprint: 32 bytes required');
  let bits = 0;
  let acc = 0;
  let out = '';
  for (let i = 0; i < fp.length && out.length < 28; i++) {
    acc = (acc << 8) | fp[i];
    bits += 8;
    while (bits >= 5 && out.length < 28) {
      out += ALPHABET[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  const groups = [];
  for (let i = 0; i < 28; i += 4) groups.push(out.slice(i, i + 4));
  return groups.join(' ');
}

// The value both owners compare: SHA-256('mymaestronet-link-fp-v1' || fpListener || fpDialer || exporter), 32 bytes.
// fpListener and fpDialer are 32-byte SPKI fingerprints (listener first: the order matters); exporter is the 32-byte TLS
// exporter of THIS pairing connection, so every exchange shows its own value: a reconnect with the same keys, or a party
// in the middle (two sessions), shows a different one.
function linkFingerprint(fpListener, fpDialer, exporter) {
  if (!(fpListener instanceof Uint8Array) || fpListener.length !== 32) throw new TypeError('fingerprint: listener fingerprint of 32 bytes required');
  if (!(fpDialer instanceof Uint8Array) || fpDialer.length !== 32) throw new TypeError('fingerprint: dialer fingerprint of 32 bytes required');
  if (!(exporter instanceof Uint8Array) || exporter.length !== 32) throw new TypeError('fingerprint: exporter of 32 bytes required');
  return crypto.createHash('sha256').update(Buffer.from(LINK_FP_LABEL, 'ascii')).update(fpListener).update(fpDialer).update(exporter).digest();
}

// A public key PEM ("PUBLIC KEY") or a certificate PEM ("CERTIFICATE") -> DER SubjectPublicKeyInfo (Buffer).
// A private key PEM is refused.
function pemToSpkiDer(pem) {
  const text = Buffer.isBuffer(pem) ? pem.toString('utf8') : pem;
  if (typeof text !== 'string' || text.length > 65536) throw new TypeError('fingerprint: PEM text required');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new TypeError('fingerprint: private key refused');
  let key;
  if (/-----BEGIN (X509 )?CERTIFICATE-----/.test(text)) key = new crypto.X509Certificate(text).publicKey;
  else if (/-----BEGIN PUBLIC KEY-----/.test(text)) key = crypto.createPublicKey(text);
  else throw new TypeError('fingerprint: not a public key or certificate PEM');
  return key.export({ type: 'spki', format: 'der' });
}

module.exports = { LINK_FP_LABEL, spkiFingerprint, displayFingerprint, linkFingerprint, pemToSpkiDer };
