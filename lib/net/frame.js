'use strict';
// MyMaestroNet framing on an authenticated TLS socket.
// Frame = 1 byte type, 4 bytes big-endian payload length, payload. Max payload 1 MiB.
// Control payloads (everything but APP) are UTF-8 JSON objects, at most 16 KiB.

const T = Object.freeze({
  APP: 0x01,
  PING: 0x10,
  PONG: 0x11,
  REKEY: 0x20,
  REKEY_ACK: 0x21,
  CLOSE: 0x7f,
});
const KNOWN = new Set(Object.values(T));
const MAX_PAYLOAD = 1024 * 1024;
const MAX_CONTROL = 16 * 1024;
const HEADER = 5;

function perr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// payload: Buffer | string | plain object (control frames: JSON-encoded).
function encode(type, payload) {
  if (!KNOWN.has(type)) throw perr('EFRAMETYPE', 'unknown frame type');
  let body;
  if (payload === undefined || payload === null) body = Buffer.alloc(0);
  else if (Buffer.isBuffer(payload)) body = payload;
  else if (payload instanceof Uint8Array) body = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  else if (typeof payload === 'string') body = Buffer.from(payload, 'utf8');
  else body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_PAYLOAD) throw perr('EFRAMESIZE', 'frame payload too large');
  if (type !== T.APP && body.length > MAX_CONTROL) throw perr('EFRAMESIZE', 'control payload too large');
  const out = Buffer.allocUnsafe(HEADER + body.length);
  out[0] = type;
  out.writeUInt32BE(body.length, 1);
  body.copy(out, HEADER);
  return out;
}

// Incremental decoder. onFrame({ type, payload, json }) (json only for control frames), onError(err).
// After an error the decoder is dead: further pushes are ignored. push() never throws.
function createDecoder(onFrame, onError) {
  let chunks = [];
  let have = 0;
  let dead = false;

  function fail(err) {
    if (dead) return;
    dead = true;
    chunks = [];
    have = 0;
    try { onError(err); } catch { /* never out of a data handler */ }
  }

  function take(n) {
    // Remove and return the first n bytes.
    if (chunks.length && chunks[0].length >= n) {
      const first = chunks[0];
      const out = first.subarray(0, n);
      if (first.length === n) chunks.shift(); else chunks[0] = first.subarray(n);
      have -= n;
      return out;
    }
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, have);
    const out = all.subarray(0, n);
    chunks = all.length > n ? [all.subarray(n)] : [];
    have -= n;
    return out;
  }

  function peekHeader() {
    const first = chunks[0];
    if (first.length >= HEADER) return first;
    const h = Buffer.concat(chunks, have).subarray(0, HEADER);
    return h;
  }

  function push(chunk) {
    if (dead) return;
    try {
      if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
      if (chunk.length) { chunks.push(chunk); have += chunk.length; }
      while (!dead && have >= HEADER) {
        const h = peekHeader();
        const type = h[0];
        const len = h.readUInt32BE(1);
        if (!KNOWN.has(type)) return fail(perr('EFRAMETYPE', 'unknown frame type'));
        if (len > MAX_PAYLOAD) return fail(perr('EFRAMESIZE', 'frame too large'));
        if (type !== T.APP && len > MAX_CONTROL) return fail(perr('EFRAMESIZE', 'control payload too large'));
        if (have < HEADER + len) return;
        take(HEADER);
        // A Buffer copy so a frame never aliases a socket chunk that is reused.
        const payload = len ? Buffer.from(take(len)) : Buffer.alloc(0);
        let json;
        if (type !== T.APP) {
          try { json = JSON.parse(payload.toString('utf8')); } catch { return fail(perr('EFRAMEJSON', 'control payload is not JSON')); }
          if (json === null || typeof json !== 'object' || Array.isArray(json)) return fail(perr('EFRAMEJSON', 'control payload is not an object'));
        }
        try { onFrame({ type, payload, json }); } catch (e) { return fail(e); }
      }
    } catch (e) {
      fail(e);
    }
  }

  return { push, get dead() { return dead; } };
}

module.exports = { T, MAX_PAYLOAD, MAX_CONTROL, HEADER, encode, createDecoder };
