'use strict';
// Builds the draft's message (RFC 5322 / MIME): multipart/alternative with a plain and an html part (UTF-8, base64), an RFC 2047
// subject, In-Reply-To and References when replying, the disclosure line at the top and in the signature, and the mailbox's
// always-CC addresses. A line break or a control character in any header value is refused (no header injection).
const crypto = require('crypto');

const ADDR_RE = /^[^\s<>"',;:()\[\]\\@]+@[^\s<>"',;:()\[\]\\@]+\.[^\s<>"',;:()\[\]\\@]+$/;
const HEADER_BAD = /[\r\n\u0000-\u001f\u007f]/;

function disclosureLine(agentDisplay, ownerName) {
  return `I'm ${agentDisplay}, an AI agent operating on behalf of ${ownerName}.`;
}

/** One address: 'name@host' or 'Name <name@host>' -> the bare address, or throws. */
function cleanAddress(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (HEADER_BAD.test(s)) throw new Error('An address has a line break or a control character in it.');
  const m = s.match(/<([^<>]+)>\s*$/);
  const bare = (m ? m[1] : s).trim();
  if (!ADDR_RE.test(bare)) throw new Error(`"${s.slice(0, 80)}" is not an email address.`);
  return bare;
}
function cleanList(list) {
  const out = []; const seen = new Set();
  for (const v of Array.isArray(list) ? list : (v2(list))) { const a = cleanAddress(v); const k = a.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(a); } }
  return out;
}
function v2(x) { return x === undefined || x === null || x === '' ? [] : [x]; }

/** RFC 2047 for a header value that is not plain ASCII; plain ASCII stays as it is. */
function encodeHeader(text) {
  const s = String(text === undefined || text === null ? '' : text);
  if (HEADER_BAD.test(s)) throw new Error('A header has a line break or a control character in it.');
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words = []; let cur = '';
  for (const ch of Array.from(s)) {   // whole characters, so a multi-byte one is never cut
    if (Buffer.byteLength(cur + ch, 'utf8') > 45) { words.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

const b64 = (text) => (Buffer.from(String(text), 'utf8').toString('base64').match(/.{1,76}/g) || ['']).join('\r\n');
const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const textToHtml = (t) => String(t).split(/\n{2,}/).map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>')}</p>`).join('\n');

/**
 * buildMessage({ from, to, cc, alwaysCc, subject, text, html, inReplyTo, references, agentDisplay, ownerName, now }) -> { raw, to, cc, plain, html }
 *   inReplyTo: the Message-ID header of the message answered; references: its References header (a string); both optional.
 */
function buildMessage({ from, to, cc = [], alwaysCc = [], subject = '', text = '', html = '', inReplyTo = '', references = '', agentDisplay, ownerName, now = Date.now }) {
  const toList = cleanList(to);
  if (!toList.length) throw new Error('A draft needs at least one recipient.');
  const ccList = cleanList([...(Array.isArray(cc) ? cc : v2(cc)), ...(Array.isArray(alwaysCc) ? alwaysCc : [])]).filter((a) => !toList.some((t) => t.toLowerCase() === a.toLowerCase()));
  const fromAddr = cleanAddress(from);
  const line = disclosureLine(String(agentDisplay || 'an assistant').replace(/[\r\n]+/g, ' '), String(ownerName || 'the owner').replace(/[\r\n]+/g, ' '));
  const body = String(text || '').replace(/\r\n/g, '\n');
  const plain = `${line}\n\n${body}\n\n-- \n${line}`.replace(/\n/g, '\r\n');
  const htmlBody = String(html || '').trim() ? String(html) : textToHtml(body);
  const htmlFull = `<div><p>${escapeHtml(line)}</p>\n${htmlBody}\n<p>-- <br>${escapeHtml(line)}</p></div>`;
  const boundary = `=_am_${crypto.randomBytes(12).toString('hex')}`;
  const irt = String(inReplyTo || '').trim();
  const refs = String(references || '').trim();
  if (HEADER_BAD.test(irt) || HEADER_BAD.test(refs)) throw new Error('A header has a line break or a control character in it.');
  const headers = [
    `From: ${fromAddr}`,
    `To: ${toList.join(', ')}`,
    ...(ccList.length ? [`Cc: ${ccList.join(', ')}`] : []),
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date(now()).toUTCString().replace('GMT', '+0000')}`,
    ...(irt ? [`In-Reply-To: ${irt}`, `References: ${[refs, irt].filter(Boolean).join(' ')}`] : []),
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const raw = [
    headers.join('\r\n'), '',
    `--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', b64(plain),
    `--${boundary}`, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', b64(htmlFull),
    `--${boundary}--`, '',
  ].join('\r\n');
  return { raw, to: toList, cc: ccList, plain, html: htmlFull };
}

module.exports = { buildMessage, disclosureLine, cleanAddress, cleanList, encodeHeader };
