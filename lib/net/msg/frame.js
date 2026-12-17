'use strict';
// Framing for the wire protocol: length-prefixed records, a strict JSON parser,
// frame encode/decode. Strict and fail closed: anything odd is an error.
const crypto = require('node:crypto');

const MAX_FRAME = 32768;
const CONTROL_MAX = 2048;
const HELLO_MAX = 4096;
const LANES = [0, 1, 2, 3];

const CONTROL_TYPES = ['hello', 'ready', 'synced', 'ack', 'gap', 'ping', 'pong', 'stop', 'stopped',
  'reset_begin', 'reset_ok', 'reset_done', 'reset_end', 'credit', 'close'];
const DATA_TYPES = ['rpc', 'chunk'];
const KNOWN_TYPES = [...CONTROL_TYPES, ...DATA_TYPES];
const STORED_TYPES = ['rpc'];
const DATA_LANES = { rpc: [0, 1, 2], chunk: [3] };

const MAX_DEPTH = 16, MAX_ITEMS = 64, MAX_STR_BYTES = 8192;
const PART_TEXT_BYTES = 16384;   // Part.text: { text } inside a 'parts' array (protocol: strings 8192 except Part.text, 16384)
const MAX_SAFE_DIGITS = String(Number.MAX_SAFE_INTEGER); // '9007199254740991'
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const K_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CHUNK_BYTES = 8192;
const CREDIT_WINDOW = 4;

function fail(code, msg) {
  const e = new Error(msg || code);
  e.code = code;
  return e;
}

// ---- length-prefixed record decoder ---------------------------------------
function createDecoder({ onFrame, onError }) {
  const hdr = Buffer.alloc(4);
  let hdrLen = 0, body = null, bodyLen = 0, dead = false;

  function stop(err) { dead = true; body = null; onError(err); }

  function push(chunk) {
    if (dead) return;
    if (!Buffer.isBuffer(chunk)) return stop(fail('bad_chunk', 'chunk must be a Buffer'));
    let pos = 0;
    while (pos < chunk.length && !dead) {
      if (!body) { // still reading the 4-byte length
        const n = Math.min(4 - hdrLen, chunk.length - pos);
        chunk.copy(hdr, hdrLen, pos, pos + n);
        hdrLen += n; pos += n;
        if (hdrLen < 4) break;
        const len = hdr.readUInt32BE(0);
        if (len < 1 || len > MAX_FRAME) return stop(fail('frame_size', `bad frame length ${len}`));
        body = Buffer.allocUnsafe(len); bodyLen = 0;
      } else { // reading the body
        const n = Math.min(body.length - bodyLen, chunk.length - pos);
        chunk.copy(body, bodyLen, pos, pos + n);
        bodyLen += n; pos += n;
        if (bodyLen === body.length) {
          const done = body;
          body = null; bodyLen = 0; hdrLen = 0; // reset before the callback
          onFrame(done);
        }
      }
    }
  }
  return { push };
}

// ---- strict JSON parser -----------------------------------------------------
const bad = (msg) => fail('bad_json', msg);
const NUM_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;
const NUM_START = /-?[0-9][0-9.eE+-]*/y;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** opts.longKeys: top-level keys whose string has no size cap (default ['body']).
 *  opts.relaxSize: check everything except sizes (string bytes, array and object item counts): tells a body refused only for
 *  its size from one that is broken in its structure. */
function parseStrict(buf, opts) {
  const longKeys = (opts && opts.longKeys) || ['body'];
  const relaxSize = !!(opts && opts.relaxSize);
  if (!Buffer.isBuffer(buf)) throw bad('input must be a Buffer');
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) throw bad('BOM');
  let s;
  try { s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); }
  catch { throw bad('invalid UTF-8'); }
  if (LONE_SURROGATE.test(s)) throw bad('lone surrogate');

  let i = 0;
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };

  function str(maxBytes) {
    i++; // opening quote
    let out = '';
    for (;;) {
      const c = s.charCodeAt(i);
      if (Number.isNaN(c)) throw bad('unterminated string');
      if (c === 0x22) { i++; break; }
      if (c < 0x20) throw bad('control character in string');
      if (c !== 0x5C) { out += s[i++]; continue; }
      const e = s[i + 1]; // escape
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e in simple && Object.hasOwn(simple, e)) { out += simple[e]; i += 2; continue; }
      if (e !== 'u') throw bad('bad escape');
      const cu = hex4(i + 2);
      i += 6;
      if (cu >= 0xD800 && cu <= 0xDBFF) { // must be followed by a low surrogate escape
        if (s[i] !== '\\' || s[i + 1] !== 'u') throw bad('unpaired surrogate');
        const lo = hex4(i + 2);
        if (lo < 0xDC00 || lo > 0xDFFF) throw bad('unpaired surrogate');
        i += 6;
        out += String.fromCharCode(cu, lo);
      } else if (cu >= 0xDC00 && cu <= 0xDFFF) {
        throw bad('unpaired surrogate');
      } else out += String.fromCharCode(cu);
    }
    if (!relaxSize && Buffer.byteLength(out, 'utf8') > maxBytes) throw bad('string too long');
    return out;
  }
  function hex4(at) {
    const h = s.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) throw bad('bad \\u escape');
    return parseInt(h, 16);
  }

  function num() {
    NUM_START.lastIndex = i;
    const m = NUM_START.exec(s);
    if (!m || !NUM_RE.test(m[0])) throw bad('bad number');
    i += m[0].length;
    const t = m[0];
    if (/^-?[0-9]+$/.test(t)) { // integer: compare digit strings on the text
      const d = t.replace('-', '');
      if (d.length > 16 || (d.length === 16 && d > MAX_SAFE_DIGITS)) throw bad('integer out of range');
    }
    const v = Number(t);
    if (!Number.isFinite(v)) throw bad('number not finite');
    return v;
  }

  // maxBytes: the string cap for this value; key: the member name it is the value of (null for an array item); partItem: this
  // value is an item of a 'parts' array (a flag of its own, never a key name, so no wire key can pose as one); inPart: we are
  // already inside a Part (its data is ordinary JSON: a 'parts' array in there holds no protocol Parts)
  function value(depth, maxBytes, key, partItem, inPart) {
    ws();
    const c = s[i];
    if (c === '{') return obj(depth + 1, partItem === true && !inPart, inPart || partItem === true);
    if (c === '[') return arr(depth + 1, key === 'parts' && !inPart, inPart);
    if (c === '"') return str(maxBytes);
    if (c === '-' || (c >= '0' && c <= '9')) return num();
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    throw bad(s.startsWith('null', i) ? 'null not allowed' : 'unexpected token');
  }

  function arr(depth, isParts, inPart) {
    if (depth > MAX_DEPTH) throw bad('nesting too deep');
    i++;
    const out = [];
    ws();
    if (s[i] === ']') { i++; return out; }
    for (;;) {
      if (!relaxSize && out.length >= MAX_ITEMS) throw bad('array too long');
      out.push(value(depth, MAX_STR_BYTES, null, isParts, inPart));
      ws();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; return out; }
      throw bad('bad array');
    }
  }

  function obj(depth, isPart, inPart) {
    if (depth > MAX_DEPTH) throw bad('nesting too deep');
    i++;
    const out = {}, seen = new Set();
    ws();
    if (s[i] === '}') { i++; return out; }
    for (;;) {
      ws();
      if (s[i] !== '"') throw bad('object key expected');
      const k = str(MAX_STR_BYTES);
      if (FORBIDDEN_KEYS.has(k)) throw bad('forbidden key');
      if (seen.has(k)) throw bad('duplicate key');
      if (!relaxSize && seen.size >= MAX_ITEMS) throw bad('object too large');
      seen.add(k);
      ws();
      if (s[i] !== ':') throw bad('colon expected');
      i++;
      // long strings for the listed keys directly in the top-level object; Part.text (a 'text' member of an item of a
      // 'parts' array) up to 16384 bytes; every other string up to 8192 bytes
      const cap = depth === 1 && longKeys.includes(k) ? Infinity : isPart && k === 'text' ? PART_TEXT_BYTES : MAX_STR_BYTES;
      out[k] = value(depth, cap, k, false, inPart);
      ws();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; return out; }
      throw bad('bad object');
    }
  }

  ws();
  if (s[i] !== '{') throw bad('top level must be an object');
  const result = value(0, MAX_STR_BYTES, null, false, false);
  ws();
  if (i !== s.length) throw bad('trailing garbage');
  return result;
}

// ---- native credit and chunk bodies (protocol "File state and flow control") -----------------------------------------
const isN = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, required, optional) => Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) &&
  required.every((k) => Object.prototype.hasOwnProperty.call(o, k));

/** credit {transfer:I, next:N, limit:N, rewind?:B, error?:K}: next <= limit <= next+4 unless error. True or false, never throws. */
function validCredit(b) {
  if (!isObj(b) || !onlyKeys(b, ['transfer', 'next', 'limit'], ['rewind', 'error'])) return false;
  if (typeof b.transfer !== 'string' || !HEX32.test(b.transfer) || !isN(b.next) || !isN(b.limit)) return false;
  if (b.rewind !== undefined && typeof b.rewind !== 'boolean') return false;
  if (b.error !== undefined) return typeof b.error === 'string' && K_RE.test(b.error);
  return b.next <= b.limit && b.limit <= b.next + CREDIT_WINDOW;
}

/** chunk {transfer:I, index:N, sha256:H, data:S}: data is canonical padded base64 of at most 8192 bytes. True or false, never throws. */
function validChunk(b) {
  if (!isObj(b) || !onlyKeys(b, ['transfer', 'index', 'sha256', 'data'], [])) return false;
  if (typeof b.transfer !== 'string' || !HEX32.test(b.transfer) || !isN(b.index)) return false;
  if (typeof b.sha256 !== 'string' || !HEX64.test(b.sha256) || typeof b.data !== 'string') return false;
  if (b.data.length > Math.ceil(CHUNK_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b.data)) return false;
  const raw = Buffer.from(b.data, 'base64');
  return raw.length <= CHUNK_BYTES && raw.toString('base64') === b.data;
}

const BODY_CHECK = { credit: validCredit, chunk: validChunk };

// ---- digest, encode, decode -------------------------------------------------
function contentDigest(type, lane, bodyBytes) {
  return crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from([0]), Buffer.from([lane]), bodyBytes]))
    .digest('hex');
}

// Every lane 0 frame is at most 2048 octets, except hello (4096); data lanes up to the record maximum.
function sizeLimit(type, lane) {
  if (type === 'hello') return HELLO_MAX;
  return CONTROL_TYPES.includes(type) || lane === 0 ? CONTROL_MAX : MAX_FRAME;
}

function encodeFrame({ lane, type, id, bodyObj, epoch, seq }) {
  if (!LANES.includes(lane)) throw fail('bad_frame', 'bad lane');
  if (!KNOWN_TYPES.includes(type)) throw fail('unknown_type', 'unknown type');
  if (typeof id !== 'string' || !HEX32.test(id)) throw fail('bad_frame', 'bad id');
  const stored = epoch !== undefined && seq !== undefined;
  if (stored && (typeof epoch !== 'string' || !HEX32.test(epoch) ||
      !Number.isSafeInteger(seq) || seq < 1)) throw fail('bad_frame', 'bad epoch/seq');
  if (BODY_CHECK[type] && !BODY_CHECK[type](bodyObj)) throw fail('bad_frame', 'bad ' + type + ' body');
  const json = JSON.stringify(bodyObj);
  if (typeof json !== 'string') throw fail('bad_frame', 'body not serialisable');
  const bodyBytes = Buffer.from(json, 'utf8');
  // Never send what the other side's strict parser refuses (a string over 8192 bytes not under a top-level 'body', a lone
  // surrogate, too deep, too many items...): the caller turns this into a refusal of that one message.
  if (type === 'rpc') {
    try { parseStrict(bodyBytes); } catch (e) { throw fail('body_invalid', 'body would not parse: ' + (e && e.message ? e.message : 'invalid')); }
  }
  const frame = { v: 1, lane, type, id, body: bodyBytes.toString('base64') };
  if (stored) { frame.epoch = epoch; frame.seq = seq; }
  const rec = Buffer.from(JSON.stringify(frame), 'utf8');
  if (rec.length > MAX_FRAME || rec.length > sizeLimit(type, lane)) throw fail('frame_size', 'record too large');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(rec.length, 0);
  return { bytes: Buffer.concat([head, rec]), frame, digest: contentDigest(type, lane, bodyBytes), bodyBytes };
}

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REQUIRED = ['v', 'lane', 'type', 'id', 'body'];
const OPTIONAL = ['epoch', 'seq'];
const badFrame = (msg) => fail('bad_frame', msg);

function decodeFrame(recordBuf) {
  const frame = parseStrict(recordBuf);
  const keys = Object.keys(frame);
  if (!REQUIRED.every((k) => keys.includes(k)) ||
      !keys.every((k) => REQUIRED.includes(k) || OPTIONAL.includes(k))) throw badFrame('bad keys');
  const hasE = 'epoch' in frame, hasS = 'seq' in frame;
  if (hasE !== hasS) throw badFrame('epoch and seq go together');

  const { v, lane, type, id, body } = frame;
  if (v !== 1) throw badFrame('bad version');
  if (!Number.isInteger(lane) || lane < 0 || lane > 3) throw badFrame('bad lane');
  if (typeof type !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(type)) throw badFrame('bad type');
  if (!KNOWN_TYPES.includes(type)) throw fail('unknown_type', 'unknown type');
  if (typeof id !== 'string' || !HEX32.test(id)) throw badFrame('bad id');
  if (typeof body !== 'string' || !B64_RE.test(body)) throw badFrame('bad base64');
  const bodyBytes = Buffer.from(body, 'base64');
  if (bodyBytes.toString('base64') !== body) throw badFrame('non-canonical base64');

  if (hasE) {
    if (typeof frame.epoch !== 'string' || !HEX32.test(frame.epoch)) throw badFrame('bad epoch');
    if (!Number.isSafeInteger(frame.seq) || frame.seq < 1) throw badFrame('bad seq');
    if (!STORED_TYPES.includes(type)) throw badFrame('type cannot be stored');
  }
  if (CONTROL_TYPES.includes(type)) {
    if (lane !== 0) throw badFrame('control frame on a data lane');
    if (recordBuf.length > sizeLimit(type)) throw badFrame('control frame too large');
  } else if (!DATA_LANES[type].includes(lane)) throw badFrame('type not allowed on this lane');
  else if (recordBuf.length > sizeLimit(type, lane)) throw badFrame('lane 0 frame too large');

  // An rpc body that fails the strict parser is refused as that one message (bodyError), not as a broken frame: the frame
  // itself (length, lane, ids, sequence) is sound, and closing would only bring the same frame back after the reconnect.
  // Control frames keep failing hard.
  if (type === 'rpc') {
    let body;
    try { body = parseStrict(bodyBytes); } catch (e) {
      return { frame, bodyBytes, body: null, bodyError: (e && e.message) || 'invalid body', digest: contentDigest(type, lane, bodyBytes) };
    }
    return { frame, bodyBytes, body, digest: contentDigest(type, lane, bodyBytes) };
  }
  // a chunk's data is base64 of up to 8192 bytes (10924 characters): the one string a body may hold beyond 8192 bytes
  const parsed = parseStrict(bodyBytes, type === 'chunk' ? { longKeys: ['data'] } : undefined);
  if (BODY_CHECK[type] && !BODY_CHECK[type](parsed)) throw badFrame('bad ' + type + ' body');
  return { frame, bodyBytes, body: parsed, digest: contentDigest(type, lane, bodyBytes) };
}

module.exports = {
  MAX_FRAME, CONTROL_MAX, HELLO_MAX, LANES, CONTROL_TYPES, KNOWN_TYPES, STORED_TYPES,
  createDecoder, parseStrict, encodeFrame, decodeFrame, contentDigest,
  validCredit, validChunk, CHUNK_BYTES, CREDIT_WINDOW,
};
