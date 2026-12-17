'use strict';
// A self-signed X.509 v3 certificate for a link key, built and signed in-process (no openssl, no temporary files).
// Only what a link needs: subject = issuer = CN "MyMaestroNet link", a random positive 128-bit serial, validity from
// now to 9999-12-31 23:59:59Z (RFC 5280 4.1.2.5: "no well-defined expiration date"; peers never look at dates anyway),
// basicConstraints critical CA:FALSE, keyUsage critical digitalSignature, ECDSA with SHA-256 over a P-256 key.
//
// selfSignedCert(privateKey: KeyObject) -> PEM string

const crypto = require('node:crypto');

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
function oid(text) {
  const n = text.split('.').map(Number);
  const out = [40 * n[0] + n[1]];
  for (const v of n.slice(2)) {
    const b = [v & 0x7f];
    let x = Math.floor(v / 128);
    while (x > 0) { b.unshift((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octets = (b) => tlv(0x04, b);
const bits = (b) => tlv(0x03, Buffer.from([0x00]), b);   // no unused bits
function integer(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0x00 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return tlv(0x02, b);
}
function utcOrGeneral(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const y = d.getUTCFullYear();
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  // RFC 5280 4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050
  return y >= 1950 && y < 2050 ? tlv(0x17, Buffer.from(`${p(y % 100)}${rest}`, 'ascii')) : tlv(0x18, Buffer.from(`${p(y, 4)}${rest}`, 'ascii'));
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const NAME = seq(set(seq(oid('2.5.4.3'), utf8('MyMaestroNet link'))));
const EXTENSIONS = tlv(0xa3, seq(
  seq(oid('2.5.29.19'), bool(true), octets(seq())),                                  // basicConstraints critical, cA FALSE (default)
  seq(oid('2.5.29.15'), bool(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))),   // keyUsage critical, digitalSignature
));

function selfSignedCert(privateKey, { now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  const pub = crypto.createPublicKey(privateKey);
  const det = pub.asymmetricKeyDetails || {};
  if (pub.asymmetricKeyType !== 'ec' || det.namedCurve !== 'prime256v1') throw new Error('selfcert: a P-256 key is required');
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial.every((x) => x === 0)) serial[15] = 1;
  const from = new Date(Math.floor(now() / 1000) * 1000);
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),             // version v3
    integer(serial),
    ECDSA_SHA256,
    NAME,
    seq(utcOrGeneral(from), utcOrGeneral(new Date(Date.UTC(9999, 11, 31, 23, 59, 59)))),
    NAME,
    pub.export({ type: 'spki', format: 'der' }),
    EXTENSIONS,
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, ECDSA_SHA256, bits(sig));
  const x = new crypto.X509Certificate(der);   // refuses anything malformed
  if (!x.verify(pub)) throw new Error('selfcert: the certificate does not verify');
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

module.exports = { selfSignedCert };
