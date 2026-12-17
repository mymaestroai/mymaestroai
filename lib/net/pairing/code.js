'use strict';
// Pairing codes: 12 characters of Crockford base32, shown XXXX-XXXX-XXXX.
// The first 4 are the public pairing number; the last 8 are the secret (8 x 5 = 40 bits).

const crypto = require('node:crypto');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O, U
const CODE_LENGTH = 12;
const NUMBER_LENGTH = 4;
const SECRET_LENGTH = 8;
const SECRET_BITS = SECRET_LENGTH * 5;

function randomChars(n, randomBytes) {
  const bytes = randomBytes(n);
  if (!bytes || bytes.length < n) throw new Error('code: random source returned too few bytes');
  let out = '';
  for (let i = 0; i < n; i++) out += ALPHABET[bytes[i] & 31]; // 32 symbols: uniform, no bias
  return out;
}

// Returns { code: 'XXXX-XXXX-XXXX', pairingNumber, secret }.
function generateCode(randomBytes = crypto.randomBytes) {
  const raw = randomChars(CODE_LENGTH, randomBytes);
  return formatCode(raw);
}

function formatCode(raw) {
  return {
    code: raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12),
    pairingNumber: raw.slice(0, NUMBER_LENGTH),
    secret: raw.slice(NUMBER_LENGTH),
  };
}

// Lenient normalisation: case, spaces, dashes (hyphen, en and em dash), I and L read as 1, O as 0.
// Returns the upper-case string over ALPHABET, or null if any other character is present.
function normalize(input) {
  if (typeof input !== 'string') return null;
  if (input.length > 64) return null;
  let s = input.toUpperCase().replace(/[\s\-‐-―−]/g, '');
  s = s.replace(/[IL]/g, '1').replace(/O/g, '0');
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s;
}

// Parses a whole code; returns { code, pairingNumber, secret } or null.
function parseCode(input) {
  const s = normalize(input);
  if (s === null || s.length !== CODE_LENGTH) return null;
  return formatCode(s);
}

function parsePairingNumber(input) {
  const s = normalize(input);
  return s !== null && s.length === NUMBER_LENGTH ? s : null;
}

function parseSecret(input) {
  const s = normalize(input);
  return s !== null && s.length === SECRET_LENGTH ? s : null;
}

// Constant-time comparison of two code strings (or two secrets) after normalising both. Unparseable input is never equal.
function codesEqual(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  const ba = Buffer.from(na === null ? '' : na, 'ascii');
  const bb = Buffer.from(nb === null ? '' : nb, 'ascii');
  const len = Math.max(ba.length, bb.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  ba.copy(pa);
  bb.copy(pb);
  const same = crypto.timingSafeEqual(pa, pb);
  return same && na !== null && nb !== null && ba.length === bb.length && ba.length > 0;
}

module.exports = {
  ALPHABET,
  CODE_LENGTH,
  NUMBER_LENGTH,
  SECRET_LENGTH,
  SECRET_BITS,
  generateCode,
  parseCode,
  parsePairingNumber,
  parseSecret,
  codesEqual,
  normalize,
};
