'use strict';
// The pairing session of a MyMaestroNet link, on top of CPace.
//   dialer = CPace initiator (redeems the code), listener = responder (opened the window).
//   Messages are plain objects with base64url strings: pair_start {Ya}, pair_answer {Yb, tag}, pair_confirm {tag}.
//   Every failure throws PairError with a short code and leaves the side failed (it refuses all further calls).

const crypto = require('node:crypto');
const cpace = require('./cpace');
const { parseSecret } = require('./code');

const CI_LABEL = 'mymaestronet-pairing-v1';
const ALPN_PAIR = 'mmnet-pair/1';
const EXPORTER_LABEL = 'EXPORTER-mymaestronet-pairing-v1'; // tlsSocket.exportKeyingMaterial(32, EXPORTER_LABEL)
const POINT_B64_LENGTH = 43; // 32 bytes
const TAG_B64_LENGTH = 86; // 64 bytes (HMAC-SHA-512)
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_SEALED_BYTES = 12 * 1024;

class PairError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PairError';
    this.code = code;
  }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

// Strict base64url of an exact byte length: right alphabet, right length, canonical (re-encodes to the same text).
function fromB64u(value, bytes, lengthChars, code) {
  if (typeof value !== 'string' || value.length !== lengthChars) throw new PairError(code === 'bad_encoding' ? 'bad_length' : code);
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new PairError('bad_encoding');
  const buf = Buffer.from(value, 'base64url');
  if (buf.length !== bytes || buf.toString('base64url') !== value) throw new PairError('bad_encoding');
  return buf;
}

function fromB64uAny(value, minBytes, maxBytes) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil((maxBytes * 4) / 3) + 2) throw new PairError('bad_length');
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new PairError('bad_encoding');
  const buf = Buffer.from(value, 'base64url');
  if (buf.toString('base64url') !== value) throw new PairError('bad_encoding');
  if (buf.length < minBytes || buf.length > maxBytes) throw new PairError('bad_length');
  return buf;
}

function asObject(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new PairError('bad_message');
  return msg;
}

function checkFp(fp, what) {
  if (!(fp instanceof Uint8Array) || fp.length !== 32) throw new PairError('bad_input_' + what);
  return Buffer.from(fp);
}

// Channel identifier, in this order, length-prefixed: label, ALPN, listener key fingerprint, dialer key fingerprint
// (each as this end saw it), the 32-byte TLS exporter value.
function buildChannelInput({ listenerFp, dialerFp, exporter }) {
  const ex = exporter instanceof Uint8Array && exporter.length === 32 ? Buffer.from(exporter) : null;
  if (!ex) throw new PairError('bad_input_exporter');
  return cpace.lvCat(
    Buffer.from(CI_LABEL, 'ascii'),
    Buffer.from(ALPN_PAIR, 'ascii'),
    checkFp(listenerFp, 'listener_fp'),
    checkFp(dialerFp, 'dialer_fp'),
    ex,
  );
}

function prsFromSecret(secret) {
  const s = parseSecret(secret);
  if (s === null) throw new PairError('bad_input_secret');
  return Buffer.from(s, 'ascii'); // upper-cased ASCII
}

function hkdf(isk, label) {
  return Buffer.from(crypto.hkdfSync('sha512', isk, Buffer.alloc(0), Buffer.from(CI_LABEL + ' ' + label, 'ascii'), 32));
}

// From ISK: separate keys for the dialer's confirmation, the listener's confirmation, and the payload (AES-256-GCM).
function deriveKeys(isk) {
  return {
    dialerConfirm: hkdf(isk, 'dialer-confirm'),
    listenerConfirm: hkdf(isk, 'listener-confirm'),
    payload: hkdf(isk, 'payload'),
  };
}

// Confirmation tag per draft section 10.4: MAC over the confirming party's own CPace message, lv_cat(Y, AD).
function tagFor(key, Y) {
  return cpace.confirmationTag(key, Y, Buffer.alloc(0));
}

// The additional data of the sealed payload: a hash of the channel identifier, so a payload only opens in its own session.
function aadOf(ci) {
  return crypto.createHash('sha256').update(ci).digest();
}

function aadBuf(aad) {
  if (typeof aad === 'string') return Buffer.from(aad, 'utf8');
  if (aad instanceof Uint8Array) return Buffer.from(aad);
  throw new PairError('bad_input_aad');
}

function sealPayload(key, payload, aad) {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new PairError('bad_input_key');
  const plain = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  if (plain.length > MAX_SEALED_BYTES) throw new PairError('bad_length');
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: GCM_TAG_BYTES });
  c.setAAD(aadBuf(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return b64u(Buffer.concat([nonce, ct, c.getAuthTag()]));
}

// Returns the plaintext Buffer; throws PairError('bad_payload') for any change, wrong key or other additional data.
function openPayload(key, sealed, aad) {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new PairError('bad_input_key');
  const raw = fromB64uAny(sealed, NONCE_BYTES + GCM_TAG_BYTES, NONCE_BYTES + GCM_TAG_BYTES + MAX_SEALED_BYTES);
  const ad = aadBuf(aad);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, NONCE_BYTES), { authTagLength: GCM_TAG_BYTES });
    d.setAAD(ad);
    d.setAuthTag(raw.subarray(raw.length - GCM_TAG_BYTES));
    return Buffer.concat([d.update(raw.subarray(NONCE_BYTES, raw.length - GCM_TAG_BYTES)), d.final()]);
  } catch (e) {
    throw new PairError('bad_payload');
  }
}

function openPayloadJson(key, sealed, aad) {
  const plain = openPayload(key, sealed, aad);
  try {
    return JSON.parse(plain.toString('utf8'));
  } catch (e) {
    throw new PairError('bad_payload');
  }
}

function wipe(obj) {
  for (const k of Object.keys(obj)) if (Buffer.isBuffer(obj[k])) obj[k].fill(0);
}

// A side wrapper: states 'new' -> ... -> 'confirmed' | 'failed'. Any throw marks the side failed.
function guard(side, from, fn) {
  if (side._state === 'failed') throw new PairError('failed');
  if (side._state !== from) {
    side._fail();
    throw new PairError('bad_state');
  }
  try {
    return fn();
  } catch (e) {
    side._fail();
    if (e instanceof PairError) throw e;
    if (e instanceof cpace.CpaceError) throw new PairError(e.code.startsWith('bad_input') ? 'bad_input' : e.code);
    throw new PairError('internal');
  }
}

function makeCommon(params) {
  const { listenerFp, dialerFp, exporter, secret, random } = params;
  const ci = buildChannelInput({ listenerFp, dialerFp, exporter });
  return { ci, aad: aadOf(ci), prs: prsFromSecret(secret), random };
}

// The dialer: the initiator. start() -> pair_start; answer(pair_answer) -> pair_confirm (listener tag checked first).
function dialerSide(params) {
  const common = makeCommon(params);
  const side = {
    _state: 'new',
    _common: common, // the secret and the channel input, kept so destroy() can wipe them (and a test can look)
    _fail() {
      this._state = 'failed';
      cpace.destroyState(this._cp);
      this._cp = null;
      this._keys && wipe(this._keys);
      this._keys = null;
    },
    // Wipes every retained buffer (scalar, keys, the secret and the channel input). The side refuses everything after.
    destroy() {
      this._fail();
      wipe(common);
    },
    start() {
      return guard(this, 'new', () => {
        const r = cpace.initiate({ prs: common.prs, ci: common.ci, random: common.random });
        this._cp = r.state;
        this._state = 'started';
        return { Ya: b64u(r.message) };
      });
    },
    answer(msg) {
      return guard(this, 'started', () => {
        const m = asObject(msg);
        const Yb = fromB64u(m.Yb, 32, POINT_B64_LENGTH, 'bad_length');
        const tag = fromB64u(m.tag, 64, TAG_B64_LENGTH, 'bad_length');
        const cp = this._cp;
        this._cp = null;
        let r;
        let keys;
        try {
          r = cpace.finish(cp, Yb);
          keys = deriveKeys(r.isk);
        } finally {
          cpace.destroyState(cp);
          if (r) r.isk.fill(0);
        }
        if (!cpace.tagsEqual(tag, tagFor(keys.listenerConfirm, Yb))) {
          wipe(keys);
          throw new PairError('confirm_failed');
        }
        this._keys = keys;
        this._state = 'confirmed';
        return { tag: b64u(tagFor(keys.dialerConfirm, r.Ya)) };
      });
    },
    // The sealed payload from the listener; only after the listener's confirmation was checked.
    openPayload(sealed) {
      return guard(this, 'confirmed', () => openPayload(this._keys.payload, sealed, common.aad));
    },
    openPayloadJson(sealed) {
      return guard(this, 'confirmed', () => openPayloadJson(this._keys.payload, sealed, common.aad));
    },
    // The sealed payload for the listener (names and so on); only after the listener's confirmation was checked.
    sealPayload(payload) {
      return guard(this, 'confirmed', () => sealPayload(this._keys.payload, payload, common.aad));
    },
  };
  return side;
}

// The listener: the responder. answer(pair_start) -> pair_answer; confirm(pair_confirm) -> true (dialer tag checked).
function listenerSide(params) {
  const common = makeCommon(params);
  const side = {
    _state: 'new',
    _common: common, // the secret and the channel input, kept so destroy() can wipe them (and a test can look)
    _fail() {
      this._state = 'failed';
      this._keys && wipe(this._keys);
      this._keys = null;
      this._dialerTag && this._dialerTag.fill(0);
      this._dialerTag = null;
    },
    // Wipes every retained buffer (keys, the expected tag, the secret and the channel input). The side refuses everything after.
    destroy() {
      this._fail();
      wipe(common);
    },
    answer(msg) {
      return guard(this, 'new', () => {
        const m = asObject(msg);
        const Ya = fromB64u(m.Ya, 32, POINT_B64_LENGTH, 'bad_length');
        const r = cpace.respond({ prs: common.prs, ci: common.ci, random: common.random }, Ya);
        let keys;
        try {
          keys = deriveKeys(r.isk);
        } finally {
          r.isk.fill(0);
        }
        this._keys = keys;
        this._dialerTag = tagFor(keys.dialerConfirm, Ya);
        this._state = 'answered';
        return { Yb: b64u(r.Yb), tag: b64u(tagFor(keys.listenerConfirm, r.Yb)) };
      });
    },
    confirm(msg) {
      return guard(this, 'answered', () => {
        const m = asObject(msg);
        const tag = fromB64u(m.tag, 64, TAG_B64_LENGTH, 'bad_length');
        if (!cpace.tagsEqual(tag, this._dialerTag)) throw new PairError('confirm_failed');
        this._dialerTag.fill(0);
        this._dialerTag = null;
        this._state = 'confirmed';
        return true;
      });
    },
    // Sealed payloads, only after the dialer's tag was checked.
    sealPayload(payload) {
      return guard(this, 'confirmed', () => sealPayload(this._keys.payload, payload, common.aad));
    },
    openPayload(sealed) {
      return guard(this, 'confirmed', () => openPayload(this._keys.payload, sealed, common.aad));
    },
    openPayloadJson(sealed) {
      return guard(this, 'confirmed', () => openPayloadJson(this._keys.payload, sealed, common.aad));
    },
  };
  return side;
}

module.exports = {
  CI_LABEL,
  ALPN_PAIR,
  EXPORTER_LABEL,
  PairError,
  buildChannelInput,
  deriveKeys,
  sealPayload,
  openPayload,
  openPayloadJson,
  dialerSide,
  listenerSide,
};
