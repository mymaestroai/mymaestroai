'use strict';
// looksLikeSecret(text): true when text looks like it holds a password, key or token. Used to REFUSE a team-board post
// (the existing scrubText helpers only redact). Built from the settings journal's SECRET_PATTERNS (without its generic
// long-token rule, replaced below by a stricter one so file paths and long names are not flagged) and the linked-models
// CREDENTIAL_RES, plus private-key blocks and long mixed-class tokens. The two source modules are loaded on first use.

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const TOKEN_RE = /[A-Za-z0-9_-]{32,}/g;

let lists = null;
function sourceLists() {
  if (lists) return lists;
  const out = [];
  try { const p = require('./settings-journal').SECRET_PATTERNS; if (Array.isArray(p)) out.push(...p.slice(0, -1)); } catch { /* module not loadable here: the built-in rules below still apply */ }
  try { const c = require('./net/linked-models').CREDENTIAL_RES; if (Array.isArray(c)) out.push(...c); } catch { /* same */ }
  lists = out;
  return lists;
}

function hit(re, text) {
  re.lastIndex = 0;
  const r = re.test(text);
  re.lastIndex = 0;
  return r;
}

// A long run that mixes upper case, lower case and digits and is not made of separated words (file names, slugs).
function mixedToken(tok) {
  if (!/[A-Z]/.test(tok) || !/[a-z]/.test(tok) || !/\d/.test(tok)) return false;
  const seps = (tok.match(/[-_]/g) || []).length;
  return seps <= 3;
}

function looksLikeSecret(text) {
  const t = String(text === undefined || text === null ? '' : text);
  if (!t) return false;
  if (PRIVATE_KEY_RE.test(t)) return true;
  for (const re of sourceLists()) if (hit(re, t)) return true;
  const toks = t.match(TOKEN_RE) || [];
  return toks.some(mixedToken);
}

module.exports = { looksLikeSecret };
