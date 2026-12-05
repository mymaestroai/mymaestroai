'use strict';
// Is an incoming email really from the address it says? Gmail's own verdict only: the FIRST Authentication-Results header whose
// value starts with mx.google.com (a sender can add its own headers below it). Verified when, for d = the From address's domain:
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

/** The bare lower-case address of a From value ("Name <a@b>" or "a@b"). The LAST angle-bracket group is the address: a display
 *  name may itself hold "<owner@example.org>" text. */
function addressOf(from) {
  const all = [...String(from || '').matchAll(/<([^<>]+)>/g)];
  return (all.length ? all[all.length - 1][1] : String(from || '')).trim().toLowerCase();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// opts.arc (default false): the owner switched on "accept forwarded mail checked by the sender's mail filter (ARC)" for this
// sender. Then, inside Gmail's own arc=pass (...) part of that same first mx.google.com header, dkim=pass dkdomain=<domain> or
// dmarc=pass fromdomain=<domain> also verifies. SPF alone inside it never does, and arc=fail never.
function verdict(headers, fromAddress, opts = {}) {
  const addr = addressOf(fromAddress);
  const domain = addr.includes('@') ? addr.split('@').pop() : '';
  const all = Array.isArray(headers) ? headers.filter((h) => /^authentication-results$/i.test(String(h && h.name))).map((h) => String(h.value)) : [headerOf(headers, 'Authentication-Results')];
  const auth = all.find((v) => /^\s*mx\.google\.com\b/i.test(v)) || '';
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

module.exports = { verdict, isAutoReply, headerOf, addressOf };
