'use strict';
// Reads the display account facts from the local Claude and Codex config files.
// Only built-ins (fs, path, os). Returns small, whitelisted records:
// { email, plan, org } for Claude, { email, plan } for Codex. Nothing else from
// the files is ever returned (no tokens, no ids). Any problem -> null.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_SIZE = 5 * 1024 * 1024; // 5 MB
const CONTROL_RE = /[\x00-\x1f\x7f]/g; // control characters (kept out of display fields)
const EMAIL_BAD_RE = /[\s\x00-\x1f\x7f]/; // whitespace or control characters make an email invalid

// The claims block of a fake/offline test token is plain JSON; never a real token.
const PLAN_CLAIM_KEY = 'https://api.openai.com/auth';
const PLAN_WORDS = {
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  team: 'ChatGPT Team',
  business: 'ChatGPT Business',
  enterprise: 'ChatGPT Enterprise',
  free: 'ChatGPT Free'
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Trim, drop control characters, cut to `max` chars, null when empty afterwards.
function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(CONTROL_RE, '').trim().slice(0, max);
  return cleaned.length > 0 ? cleaned : null;
}

// Email checks shared by both readers: string, 3..254 chars after trim, exactly one
// '@' with text on both sides, no whitespace or control characters. Else null.
function validEmail(v) {
  if (typeof v !== 'string') return null;
  const e = v.trim();
  if (e.length < 3 || e.length > 254) return null;
  const parts = e.split('@');
  if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) return null;
  if (EMAIL_BAD_RE.test(e)) return null;
  return e;
}

// stat first: missing, not a regular file, or larger than 5 MB -> null. Read+parse;
// any error -> null (never throw).
function readJsonFile(file, fsImpl) {
  try {
    const st = fsImpl.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > MAX_SIZE) return null;
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Reads <CLAUDE_CONFIG_DIR or homedir>/.claude.json.
// Returns { email, plan, org } or null. org is nulled when it looks like a
// personal account (equals the email, "<email>'s Organization", or "Personal...").
function readClaudeAccount({ env = process.env, homedir = os.homedir(), fsImpl = fs } = {}) {
  try {
    const file = env.CLAUDE_CONFIG_DIR
      ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json')
      : path.join(homedir, '.claude.json');
    const j = readJsonFile(file, fsImpl);
    if (!j) return null;
    const a = j && j.oauthAccount;
    if (!isPlainObject(a)) return null;

    const email = validEmail(a.emailAddress);
    if (!email) return null; // no usable email = no record

    const plan = cleanText(a.planDisplayName, 60);
    let org = cleanText(a.organizationName, 100);
    if (org !== null) {
      const oLower = org.toLowerCase();
      const suffix1 = "'s organization";
      if (oLower === email.toLowerCase() ||
          oLower.endsWith(suffix1) ||
          oLower.startsWith('personal')) org = null;
    }
    return { email, plan, org };
  } catch {
    return null;
  }
}

// Reads <CODEX_HOME or homedir/.codex>/auth.json.
// Only the middle (claims) part of the id token is decoded; the token and every
// other field are dropped. Returns { email, plan } or null.
function readCodexAccount({ env = process.env, homedir = os.homedir(), fsImpl = fs } = {}) {
  try {
    const dir = env.CODEX_HOME || path.join(homedir, '.codex');
    const file = path.join(dir, 'auth.json');
    const j = readJsonFile(file, fsImpl);
    if (!j || !isPlainObject(j.tokens)) return null;
    const idToken = j.tokens.id_token;
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;

    let claims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isPlainObject(claims)) return null;

    const email = validEmail(claims.email);
    if (!email) return null;

    let plan = null;
    const block = claims[PLAN_CLAIM_KEY];
    const raw = isPlainObject(block) ? block.chatgpt_plan_type : null;
    if (typeof raw === 'string' && /^[a-z_]{1,30}$/.test(raw)) {
      plan = Object.prototype.hasOwnProperty.call(PLAN_WORDS, raw) ? PLAN_WORDS[raw] : null; // unknown plan type (or an inherited name such as 'constructor') -> null
    }
    return { email, plan };
  } catch {
    return null;
  }
}

module.exports = { readClaudeAccount, readCodexAccount };
