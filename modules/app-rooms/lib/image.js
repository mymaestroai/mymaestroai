'use strict';
// Pictures for agents, in pure JavaScript (no image program on the host is needed): the room hands over a full-size PNG; this reads it, scales it down by
// averaging boxes of pixels, and makes a JPEG (jpeg-js, a dependency of the hub) of at most MAX_BYTES. When jpeg-js is missing the answer is a scaled PNG.
// Reads 8-bit and 16-bit PNGs of every colour type that is not interlaced and 8-bit palette pictures; anything else is refused in plain words.
const zlib = require('node:zlib');

const MAX_BYTES = 1.5 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;   // a screen up to about 5K
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
class ImageError extends Error {}

function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIG)) throw new ImageError('The room did not send a PNG picture.');
  let pos = 8, w = 0, h = 0, depth = 0, ctype = -1, interlace = 0, plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (data.length !== len) throw new ImageError('The picture from the room is cut off.');
    pos += 12 + len;
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!w || !h || w * h > MAX_PIXELS) throw new ImageError('The picture from the room has a size that cannot be used.');
  if (interlace) throw new ImageError('The picture from the room is in a format that is not supported (interlaced).');
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!chans || !((depth === 8) || (depth === 16 && ctype !== 3))) throw new ImageError('The picture from the room is in a format that is not supported.');
  if (ctype === 3 && !plte) throw new ImageError('The picture from the room is in a format that is not supported.');
  const bpp = chans * (depth / 8), stride = w * bpp;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * h + 16 }); } catch { throw new ImageError('The picture from the room could not be read.'); }
  if (raw.length < (stride + 1) * h) throw new ImageError('The picture from the room could not be read.');
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    raw.copy(cur, 0, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = cur[i];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (ft !== 0) throw new ImageError('The picture from the room could not be read.');
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * bpp, st = depth / 8;
      const g = (k) => cur[s + k * st];   // the high byte of a 16-bit sample
      let r, gr, bl, al = 255;
      if (ctype === 0) { r = gr = bl = g(0); }
      else if (ctype === 2) { r = g(0); gr = g(1); bl = g(2); }
      else if (ctype === 3) { const i = cur[s]; r = plte[i * 3] || 0; gr = plte[i * 3 + 1] || 0; bl = plte[i * 3 + 2] || 0; if (trns && i < trns.length) al = trns[i]; }
      else if (ctype === 4) { r = gr = bl = g(0); al = g(1); }
      else { r = g(0); gr = g(1); bl = g(2); al = g(3); }
      out[o] = r; out[o + 1] = gr; out[o + 2] = bl; out[o + 3] = al;
    }
    const t = prev; prev = cur; cur = t;
  }
  return { width: w, height: h, data: out };
}

// Averages the pixels of each source box that falls on one target pixel.
function scale(img, width) {
  if (width >= img.width) return img;
  const height = Math.max(1, Math.round(img.height * width / img.width));
  const out = Buffer.alloc(width * height * 4);
  const fx = img.width / width, fy = img.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * fy), y1 = Math.min(img.height, Math.max(y0 + 1, Math.floor((y + 1) * fy)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * fx), x1 = Math.min(img.width, Math.max(x0 + 1, Math.floor((x + 1) * fx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const i = (yy * img.width + xx) * 4; r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++; }
      const o = (y * width + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (b) => { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function encodePng(img) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0); const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(body), 0); return Buffer.concat([len, body, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const stride = img.width * 3, raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) { const s = (y * img.width + x) * 4, o = y * (stride + 1) + 1 + x * 3; raw[o] = img.data[s]; raw[o + 1] = img.data[s + 1]; raw[o + 2] = img.data[s + 2]; }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

let jpegLib;
const jpeg = () => { if (jpegLib === undefined) { try { jpegLib = require('jpeg-js'); } catch { jpegLib = null; } } return jpegLib; };

/**
 * pictureFor(pngBuffer, maxWidth) -> { data: Buffer, mimeType, width, height, screenW, screenH }
 * width/height: the size of the returned picture; screenW/screenH: the room's screen. At most MAX_BYTES (the width is cut further when needed).
 */
function pictureFor(png, maxWidth = 1600, opts = {}) {
  const max = opts.maxBytes || MAX_BYTES;
  const full = decodePng(png);
  let width = Math.min(full.width, maxWidth);
  const lib = opts.noJpeg ? null : jpeg();
  for (let tries = 0; tries < 8; tries++) {
    const img = scale(full, width);
    let data, mimeType;
    if (lib) { data = lib.encode({ width: img.width, height: img.height, data: img.data }, tries < 2 ? 70 : 55).data; mimeType = 'image/jpeg'; }
    else { data = encodePng(img); mimeType = 'image/png'; }
    if (data.length <= max) return { data, mimeType, width: img.width, height: img.height, screenW: full.width, screenH: full.height };
    width = Math.max(160, Math.floor(width * 0.8));
  }
  throw new ImageError('The picture of the room is too large to send, even scaled down.');
}

module.exports = { decodePng, encodePng, scale, pictureFor, ImageError, MAX_BYTES };
