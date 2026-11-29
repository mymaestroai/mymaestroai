'use strict';
// Automatic continuations at the 200-tool-step limit: setting autoContinueLimit (whole number 0..50, default 10; 0 = off).
// How many times in a row one piece of work may be continued by itself in a new reply (10 = up to 2,200 steps).

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/** The stored limit when it is a whole number 0..50, else the default (also when settings cannot be read). */
function limit() {
  try {
    const v = require('./settings').getSetting('autoContinueLimit');
    if (Number.isInteger(v) && v >= 0 && v <= MAX_LIMIT) return v;
  } catch { /* fall through to the default */ }
  return DEFAULT_LIMIT;
}

module.exports = { limit, DEFAULT_LIMIT, MAX_LIMIT };
