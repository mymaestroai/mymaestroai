'use strict';
// Test helper: removes <untrusted-data id="x" source="..."> markers (open tag + its newline, newline + close tag)
// so an old assertion still checks the inner content byte-for-byte. markers() lists each pair found.
const OPEN = /<untrusted-data id="([a-z2-7]{10})" source="[^"]*">\n/g;
const CLOSE = /\n<\/untrusted-data id="([a-z2-7]{10})">/g;

function strip(text) {
  return String(text).replace(OPEN, '').replace(CLOSE, '');
}
function markers(text) {
  const s = String(text);
  const opens = [...s.matchAll(OPEN)].map((m) => m[1]);
  const closes = [...s.matchAll(CLOSE)].map((m) => m[1]);
  return { opens, closes };
}
// true when there is at least one marker and every open id has a matching close id, in order
function hasMatchedMarkers(text) {
  const { opens, closes } = markers(text);
  return opens.length > 0 && opens.length === closes.length && opens.every((id, i) => id === closes[i]);
}
module.exports = { strip, markers, hasMatchedMarkers };
