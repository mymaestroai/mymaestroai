'use strict';
// Is an incoming email really from the address it says? Gmail's own verdict only: the FIRST Authentication-Results header, and only
// when its authserv-id (the text before the first ';') is exactly mx.google.com (Gmail writes its own at the top; a sender can only
// add headers below it, so a first header from anyone else means there is no Gmail verdict). The From line must be exactly one
// mailbox (parseFrom). Verified when, for d = the From address's domain:
//   dmarc=pass ... header.from=d, or dkim=pass ... header.i / header.d = [@]d, or dkim=pass by Google Workspace's own signing
//   domain for it (<d with dots as dashes>.<digits>.gappssmtp.com). SPF alone never verifies, and neither does an ARC header
//   (ARC-Authentication-Results is written by whoever forwarded it, not by Gmail's check of the sender).
// headers: an array [{ name, value }] (the raw list) or an object { name: value }.

function headerOf(headers, name) {
  if (!headers) return '';
  const n = name.toLowerCase();
  if (Array.isArray(headers)) { const h = headers.find((x) => String(x && x.name).toLowerCase() === n); return h ? String(h.value) : ''; }
  const e = Object.entries(headers).find(([k]) => k.toLowerCase() === n);
  return e ? (Array.isArray(e[1]) ? e[1].join('\n') : String(e[1])) : '';
}

const FROM_UNREADABLE = 'the From line could not be read as one address';
const QUOTED = String.fromCharCode(1);   // stands for a quoted string once it has been taken out of the text

/**
 * Read a From value as exactly ONE mailbox: { ok: true, address (lower case) } or { ok: false }.
 * RFC 5322 comments (in parentheses, nested, with backslash pairs) are dropped; a quoted string (a display name) is set aside, so
 * nothing inside it counts; then it must be either "Name <addr>" with exactly one angle-addr and nothing after it, or a bare addr-spec.
 * Zero or several addresses, group syntax ("Team: a@b, c@d;"), a comma, an "@" in an unquoted display name, an unbalanced
 * quote, comment or bracket, and anything that is not a plain address are refused.
 */
function parseFrom(value) {
  const no = { ok: false, address: '' };
  const s = String(value === undefined || value === null ? '' : value);
  if (!s.trim() || s.length > 998 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)) return no;
  let text = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (depth > 0) {
      if (c === '\\') i++;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      continue;
    }
    if (c === '(') { depth = 1; text += ' '; continue; }
    if (c === ')' || c === '\\') return no;
    if (c === '"') {
      let j = i + 1;
      let closed = false;
      for (; j < s.length; j++) { if (s[j] === '\\') { j++; continue; } if (s[j] === '"') { closed = true; break; } }
      if (!closed) return no;
      text += QUOTED;
      i = j;
      continue;
    }
    text += c;
  }
  if (depth !== 0) return no;
  if (/[:;,]/.test(text)) return no;
  const lt = (text.match(/</g) || []).length;
  const gt = (text.match(/>/g) || []).length;
  let addr;
  if (lt === 0 && gt === 0) addr = text.trim();
  else if (lt === 1 && gt === 1 && text.indexOf('<') < text.indexOf('>')) {
    const open = text.indexOf('<');
    const close = text.indexOf('>');
    if (text.slice(close + 1).trim() || text.slice(0, open).includes('@')) return no;
    addr = text.slice(open + 1, close).trim();
  } else return no;
  const m = /^([A-Za-z0-9!#$%&'*+\/=?^_`{|}~.-]+)@([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/.exec(addr);
  if (!m || /\.\./.test(addr) || m[1].startsWith('.') || m[1].endsWith('.')) return no;
  return { ok: true, address: addr.toLowerCase() };
}

/** The bare lower-case address of a From value, or '' when it is not exactly one mailbox (see parseFrom). */
function addressOf(from) {
  const p = parseFrom(from);
  return p.ok ? p.address : '';
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// opts.arc (default false): the owner switched on "accept forwarded mail checked by the sender's mail filter (ARC)" for this
// sender. Then, inside Gmail's own arc=pass (...) part of that same first mx.google.com header, dkim=pass dkdomain=<domain> or
// dmarc=pass fromdomain=<domain> also verifies. SPF alone inside it never does, and arc=fail never.
function verdict(headers, fromAddress, opts = {}) {
  const parsed = parseFrom(fromAddress);
  if (!parsed.ok) return { verified: false, why: FROM_UNREADABLE };
  const addr = parsed.address;
  const domain = addr.split('@').pop();
  const all = Array.isArray(headers) ? headers.filter((h) => /^authentication-results$/i.test(String(h && h.name))).map((h) => String(h.value)) : [headerOf(headers, 'Authentication-Results')];
  // Only the first header counts, and only when its authserv-id is exactly mx.google.com ("mx.google.com.evil" is not).
  const auth = all.length && String(all[0]).split(';')[0].trim().toLowerCase() === 'mx.google.com' ? all[0] : '';
  if (!auth) return { verified: false, why: 'Gmail recorded no authentication result for it' };
  const fail = { verified: false, why: `Gmail found no passing signature for ${domain || 'that address'}` };
  if (!domain || !/^[a-z0-9.-]+$/.test(domain)) return fail;
  const d = escapeRe(domain);
  const ws = domain.replace(/\./g, '-');
  const end = '(?=[\\s;)]|$)';   // the domain ends here: "example.org.evil.example" is not "example.org"
  const arcPart = opts && opts.arc === true ? auth.match(/\barc=pass\s*\(([^)]*)\)/i) : null;
  const arcPass = !!arcPart && (new RegExp(`\\bdkim=pass\\s+dkdomain=${d}${end}`, 'i').test(arcPart[1])
    || new RegExp(`\\bdmarc=pass\\s+fromdomain=${d}${end}`, 'i').test(arcPart[1]));
  const pass = arcPass
    || new RegExp(`dmarc=pass[^;]*header\\.from=${d}${end}`, 'i').test(auth)
    || new RegExp(`dkim=pass[^;]*header\\.(?:i|d)=@?${d}${end}`, 'i').test(auth)
    || new RegExp(`dkim=pass[^;]*header\\.(?:i|d)=@?${escapeRe(ws)}\\.\\d+\\.gappssmtp\\.com${end}`, 'i').test(auth);
  return pass ? { verified: true, why: '' } : fail;
}

/** An automatic reply (Auto-Submitted other than "no", Precedence bulk/junk/list/auto_reply, X-Autoreply, X-Autorespond). */
function isAutoReply(headers) {
  const auto = headerOf(headers, 'Auto-Submitted');
  const prec = headerOf(headers, 'Precedence');
  return !!((auto && !/^\s*no\s*$/i.test(auto)) || /bulk|junk|list|auto_reply/i.test(prec) || headerOf(headers, 'X-Autoreply') || headerOf(headers, 'X-Autorespond'));
}

module.exports = { verdict, isAutoReply, headerOf, addressOf, parseFrom, FROM_UNREADABLE };
