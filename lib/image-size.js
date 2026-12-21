'use strict';
// Pixel size of a PNG or JPEG from its header alone (no decoding). Pure: bytes in, { width, height } or null out.
// null means "cannot tell" (wrong magic, truncated, no baseline/extended/progressive frame header, a zero side): the caller treats that as unknown.

function pngSize(b) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((v, i) => b[i] !== v)) return null;
  if (b.toString('latin1', 12, 16) !== 'IHDR' || b.readUInt32BE(8) < 8) return null;
  const width = b.readUInt32BE(16), height = b.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return null;
    while (i < b.length && b[i] === 0xff) i++;   // fill bytes
    if (i >= b.length) return null;
    const m = b[i++];
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;   // markers with no length
    if (m === 0xd9 || m === 0xda || m === 0x00) return null;   // end of image / start of scan / not a marker: no frame header before pixel data
    if (i + 2 > b.length) return null;
    const len = b.readUInt16BE(i);
    if (len < 2) return null;
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) {   // SOF0 baseline, SOF1 extended, SOF2 progressive
      if (len < 8 || i + 7 > b.length) return null;
      const height = b.readUInt16BE(i + 3), width = b.readUInt16BE(i + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += len;
  }
  return null;
}

// imageSize(buffer) -> { width, height } | null
function imageSize(buf) {
  try {
    const b = Buffer.isBuffer(buf) ? buf : null;
    if (!b) return null;
    return pngSize(b) || jpegSize(b);
  } catch { return null; }
}

// imageSizeOfDataUrl('data:image/png;base64,...') or a bare base64 string -> { width, height } | null.
function imageSizeOfDataUrl(url) {
  try {
    let s = String(url || '');
    const m = /^data:[^;,]*;base64,/i.exec(s);
    if (m) s = s.slice(m[0].length);
    else if (/^data:/i.test(s)) return null;
    return imageSize(Buffer.from(s, 'base64'));
  } catch { return null; }
}

module.exports = { imageSize, imageSizeOfDataUrl };
