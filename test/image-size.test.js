'use strict';
// lib/image-size: the pixel size of a PNG or JPEG from its header; null whenever it cannot be told.
const { test } = require('node:test');
const assert = require('node:assert');
const { imageSize, imageSizeOfDataUrl } = require('../lib/image-size');

const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const be16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const png = (w, h) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), Buffer.from('IHDR'), be32(w), be32(h), Buffer.from([8, 2, 0, 0, 0]), Buffer.alloc(8)]);
const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), be16(body.length + 2), body]);
const sof = (marker, w, h) => segment(marker, Buffer.concat([Buffer.from([8]), be16(h), be16(w), Buffer.from([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])]));
const jpeg = (w, h, { marker = 0xc0, before = [] } = {}) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...before, sof(marker, w, h), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);

test('image-size: png width and height come from IHDR', () => {
  assert.deepStrictEqual(imageSize(png(800, 450)), { width: 800, height: 450 });
  assert.deepStrictEqual(imageSize(png(2000, 1000)), { width: 2000, height: 1000 });
  assert.deepStrictEqual(imageSize(png(1, 70000)), { width: 1, height: 70000 });
});

test('image-size: jpeg baseline, extended and progressive frame headers, after other segments', () => {
  assert.deepStrictEqual(imageSize(jpeg(800, 450)), { width: 800, height: 450 });
  assert.deepStrictEqual(imageSize(jpeg(1920, 1080, { marker: 0xc1 })), { width: 1920, height: 1080 });
  assert.deepStrictEqual(imageSize(jpeg(3000, 2000, { marker: 0xc2 })), { width: 3000, height: 2000 }, 'progressive');
  const app = segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.alloc(3000, 0xc0)]));   // bytes that look like markers inside a segment are skipped by length
  const dqt = segment(0xdb, Buffer.alloc(65));
  assert.deepStrictEqual(imageSize(jpeg(640, 480, { before: [app, dqt] })), { width: 640, height: 480 });
  const fill = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff]), Buffer.from([0xe0]), be16(4), Buffer.from([0, 0]), sof(0xc0, 100, 50)]);   // fill bytes before a marker
  assert.deepStrictEqual(imageSize(fill), { width: 100, height: 50 });
});

test('image-size: wrong magic, truncated files, no frame header and zero sides are null', () => {
  assert.strictEqual(imageSize(Buffer.from('GIF89a0000000000000000000000000000')), null);
  assert.strictEqual(imageSize(Buffer.alloc(0)), null);
  assert.strictEqual(imageSize('not a buffer'), null);
  assert.strictEqual(imageSize(null), null);
  const p = png(800, 450);
  for (const n of [0, 7, 8, 15, 16, 19, 23]) assert.strictEqual(imageSize(p.subarray(0, n)), null, `png cut at ${n}`);
  const bad = Buffer.from(p); bad.write('IHDX', 12); assert.strictEqual(imageSize(bad), null, 'no IHDR');
  assert.strictEqual(imageSize(png(0, 5)), null, 'a zero side');
  const j = jpeg(800, 450);
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10]) assert.strictEqual(imageSize(j.subarray(0, n)), null, `jpeg cut at ${n}`);
  assert.strictEqual(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9])), null, 'scan before any frame header');
  assert.strictEqual(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xc3, 0, 11, 8, 0, 5, 0, 5, 1, 1, 0x11, 0])), null, 'a lossless frame (SOF3) is not read');
  assert.strictEqual(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), null, 'a segment length under 2');
  assert.strictEqual(imageSize(jpeg(0, 10)), null, 'a zero side');
  assert.strictEqual(imageSize(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x00])), null, 'junk after the start marker');
});

test('image-size: data URLs and bare base64', () => {
  const b64 = png(10, 20).toString('base64');
  assert.deepStrictEqual(imageSizeOfDataUrl(`data:image/png;base64,${b64}`), { width: 10, height: 20 });
  assert.deepStrictEqual(imageSizeOfDataUrl(b64), { width: 10, height: 20 });
  assert.deepStrictEqual(imageSizeOfDataUrl(`data:image/jpeg;base64,${jpeg(30, 40).toString('base64')}`), { width: 30, height: 40 });
  assert.strictEqual(imageSizeOfDataUrl('data:image/png,abc'), null);
  assert.strictEqual(imageSizeOfDataUrl(''), null);
  assert.strictEqual(imageSizeOfDataUrl(undefined), null);
  assert.strictEqual(imageSizeOfDataUrl('data:image/png;base64,!!!'), null);
});
