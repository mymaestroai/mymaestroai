'use strict';
// CPACE-RISTR255-SHA512 as specified by draft-irtf-cfrg-cpace-21 (section 7, 8.1, 8.3, 10.4, appendix A.1, A.2, A.3.4).
// Initiator-responder setting ("ir" transcript). Pure functions; the random source is injectable for tests.
// Only Node's standard library and @noble/curves (through ./deps.js).

const crypto = require('node:crypto');
const { RistrettoPoint } = require('./deps');

const SUITE = 'CPACE-RISTR255-SHA512';
const DSI = Buffer.from('CPaceRistretto255', 'ascii'); // G_Ristretto255.DSI
const DSI_ISK = Buffer.concat([DSI, Buffer.from('_ISK', 'ascii')]);
const S_IN_BYTES = 128; // SHA-512 input block size
const POINT_BYTES = 32;
const GROUP_SIZE_BITS = 252;
const EMPTY = Buffer.alloc(0);

class CpaceError extends Error {
  constructor(code) {
    super(code);
    this.name = 'CpaceError';
    this.code = code;
  }
}

function toBuf(x, what) {
  if (Buffer.isBuffer(x)) return x;
  if (x instanceof Uint8Array) return Buffer.from(x.buffer, x.byteOffset, x.byteLength);
  throw new CpaceError('bad_input:' + what);
}

function sha512(...parts) {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
}

// Appendix A.1: LEB128 length, then the string.
function prependLen(s) {
  s = toBuf(s, 'prependLen');
  let n = s.length;
  const out = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.concat([Buffer.from(out), s]);
}

function lvCat(...args) {
  return Buffer.concat(args.map(prependLen));
}

// Appendix A.2.
function generatorString(dsi, prs, ci, sid, sInBytes) {
  const lenZpad = Math.max(0, sInBytes - 1 - prependLen(prs).length - prependLen(dsi).length);
  return lvCat(dsi, prs, Buffer.alloc(lenZpad), ci, sid);
}

// Appendix A.3.4.
function transcriptIr(Ya, ADa, Yb, ADb) {
  return Buffer.concat([lvCat(Ya, ADa), lvCat(Yb, ADb)]);
}

// Section 8.3: generator = element_derivation(H.hash(gen_str, 64)); returns a decoded (internal) point.
function calculateGenerator(prs, ci, sid) {
  prs = toBuf(prs, 'prs');
  ci = toBuf(ci, 'ci');
  sid = toBuf(sid, 'sid');
  const hash = sha512(generatorString(DSI, prs, ci, sid, S_IN_BYTES));
  return RistrettoPoint.hashToCurve(hash);
}

function defaultRandom(n) {
  return crypto.randomBytes(n);
}

function scalarToBigint(bytes) {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

// Section 8.3: 32 random bytes, bits above 251 cleared, little-endian. A zero scalar is never used (resampled).
function sampleScalar(random) {
  const rnd = random || defaultRandom;
  for (let attempt = 0; attempt < 8; attempt++) {
    const b = Buffer.from(toBuf(rnd(32), 'random'));
    if (b.length !== 32) throw new CpaceError('bad_random');
    b[31] &= 0x0f; // 256 - 252 = top 4 bits
    if (scalarToBigint(b) !== 0n) return b;
  }
  throw new CpaceError('bad_random');
}

function isAllZero(b) {
  let acc = 0;
  for (const x of b) acc |= x;
  return acc === 0;
}

// Decodes an encoded ristretto255 element; refuses wrong length, non-canonical or invalid encodings and the identity.
function decodePoint(bytes) {
  bytes = toBuf(bytes, 'point');
  if (bytes.length !== POINT_BYTES) throw new CpaceError('bad_length');
  if (isAllZero(bytes)) throw new CpaceError('identity_point');
  let P;
  try {
    P = RistrettoPoint.fromHex(bytes);
  } catch (e) {
    throw new CpaceError('bad_point');
  }
  if (P.equals(RistrettoPoint.ZERO)) throw new CpaceError('identity_point');
  return P;
}

// G.scalar_mult(y, g): encoded y*g for a decoded point g.
function scalarMult(y, g) {
  const Y = g.multiply(scalarToBigint(y));
  return Buffer.from(Y.toRawBytes());
}

// G.scalar_mult_vfy(y, X): the encoded K = y*X, or null (G.I) when X is invalid or K is the identity.
function scalarMultVfy(y, X) {
  let P;
  try {
    P = decodePoint(X);
  } catch (e) {
    return null;
  }
  const K = P.multiply(scalarToBigint(y));
  if (K.equals(RistrettoPoint.ZERO)) return null;
  const enc = Buffer.from(K.toRawBytes());
  return isAllZero(enc) ? null : enc;
}

// ISK = H.hash(lv_cat(DSI || "_ISK", sid, K) || transcript_ir(Ya, ADa, Yb, ADb)).
function deriveIsk(sid, K, Ya, ADa, Yb, ADb) {
  return sha512(lvCat(DSI_ISK, sid, K), transcriptIr(Ya, ADa, Yb, ADb));
}

// Initiator step 1: Ya = ya * g.
function initiate({ prs, ci, sid = EMPTY, ad = EMPTY, random }) {
  const g = calculateGenerator(prs, ci, sid);
  const y = sampleScalar(random);
  const Ya = scalarMult(y, g);
  return { message: Ya, state: { y, Ya, ADa: toBuf(ad, 'ad'), sid: toBuf(sid, 'sid') } };
}

// Responder: from the initiator's message, Yb and ISK. Throws CpaceError when Ya is invalid or the identity.
function respond({ prs, ci, sid = EMPTY, ad = EMPTY, random }, Ya, ADa = EMPTY) {
  Ya = toBuf(Ya, 'Ya');
  decodePoint(Ya); // refuse early with a precise code
  const g = calculateGenerator(prs, ci, sid);
  const y = sampleScalar(random);
  let Yb;
  let K;
  try {
    Yb = scalarMult(y, g);
    K = scalarMultVfy(y, Ya);
  } finally {
    y.fill(0);
  }
  if (!K) throw new CpaceError('identity_point');
  const ADb = toBuf(ad, 'ad');
  let isk;
  try {
    isk = deriveIsk(toBuf(sid, 'sid'), K, Ya, toBuf(ADa, 'ADa'), Yb, ADb);
  } finally {
    K.fill(0);
  }
  return { message: Yb, isk, Ya, ADa: toBuf(ADa, 'ADa'), Yb, ADb };
}

// Initiator step 2: from the responder's message to ISK. Consumes the state (the scalar is wiped).
function finish(state, Yb, ADb = EMPTY) {
  Yb = toBuf(Yb, 'Yb');
  try {
    decodePoint(Yb);
    const K = scalarMultVfy(state.y, Yb);
    if (!K) throw new CpaceError('identity_point');
    try {
      const isk = deriveIsk(state.sid, K, state.Ya, state.ADa, Yb, toBuf(ADb, 'ADb'));
      return { isk, Ya: state.Ya, ADa: state.ADa, Yb, ADb: toBuf(ADb, 'ADb') };
    } finally {
      K.fill(0);
    }
  } finally {
    state.y.fill(0); // the scalar is wiped on every path, a refused point included
  }
}

// Wipes what an initiator state still holds (the scalar). Safe to call twice and on null.
function destroyState(state) {
  if (state && Buffer.isBuffer(state.y)) state.y.fill(0);
}

// Section 10.4 (key confirmation): mac_key = H.hash("CPaceMac" || sid || ISK); tag = MAC(mac_key, lv_cat(Y, AD)) with
// HMAC-SHA-512, each party over the message it sent. Roles differ because Ya and Yb differ and, in session.js, by key.
function confirmationMacKey(isk, sid = EMPTY) {
  return sha512(Buffer.from('CPaceMac', 'ascii'), sid, isk);
}

function confirmationTag(macKey, Y, AD = EMPTY) {
  return crypto.createHmac('sha512', macKey).update(lvCat(Y, AD)).digest();
}

function tagsEqual(a, b) {
  a = toBuf(a, 'tag');
  b = toBuf(b, 'tag');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  SUITE,
  DSI,
  DSI_ISK,
  S_IN_BYTES,
  GROUP_SIZE_BITS,
  CpaceError,
  prependLen,
  lvCat,
  generatorString,
  transcriptIr,
  calculateGenerator,
  sampleScalar,
  decodePoint,
  scalarMult,
  scalarMultVfy,
  deriveIsk,
  initiate,
  respond,
  finish,
  destroyState,
  confirmationMacKey,
  confirmationTag,
  tagsEqual,
};
