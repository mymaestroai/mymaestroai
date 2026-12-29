'use strict';
// figure-evidence.js - pure, no I/O. Does the text of an official page really show a figure?
// A false 'yes' stores a wrong figure as proven, so every doubt is a 'no'.

const crypto = require('node:crypto');

const FRACTION = /([\u00BC-\u00BE\u2150-\u215F\u2189])/;
const UNITS = new Set(['mg', 'mcg', 'ug', '\u03BCg', 'g', 'kg', 'ml', 'l', 'dl', 'mmol', 'meq', 'iu', 'mm', 'cm', 'hours', 'days']);
const SCALE = /[ -]?(hundred|thousand|million|billion|trillion|bn|mn)s?/iy;
// '1/2', '5:30', '130/80': a sign of division or ratio with a digit beyond it
const OVER = /\d ?[/\u2044\u2215\u2236:] ?$/;
const UNDER = /^ ?[/\u2044\u2215\u2236:] ?\d/;
// '1 1/2', '2 11/16', '1-½' and '1.5 × 10^6' are not 1, 2 or 1.5
const MIXED = /(?: and | ?- ?| )(?:\d{1,9} ?[/\u2044\u2215] ?\d|[\u00BC-\u00BE\u2150-\u215F])/y;
const TIMES_TEN = /^ ?[x\u00D7\u00B7]? ?10\^/;
const MARK = /\^[-+]?\d+/y;
const PERCENT = /^ ?(?:%|(?:per ?cent(?:age| ?um)?|pct)(?![\p{L}\p{N}]))/iu;
const PERCENT_UNIT = /%|\b(?:per ?cent(?:age)?|pct)\b/i;

const isDigit = (c) => c >= '0' && c <= '9';

// Is the character at (or the surrogate pair around) index i a letter or a number?
function isWord(s, i) {
  const c = s.charCodeAt(i);
  if (c < 128) return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (Number.isNaN(c)) return false;
  const low = c >= 0xDC00 && c <= 0xDFFF && i > 0;
  return /[\p{L}\p{N}]/u.test(String.fromCodePoint(s.codePointAt(low ? i - 1 : i)));
}

// Can something start or end between positions i-1 and i?
function isEdge(s, i) {
  if (i <= 0 || i >= s.length) return true;
  if (isWord(s, i - 1) && isWord(s, i)) return false;
  const inNumber = (j) => (s[j] === '.' || s[j] === ',') && isDigit(s[j - 1]) && isDigit(s[j + 1]);
  return !inNumber(i - 1) && !inNumber(i);
}

function normalizeText(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    // markdown quote marks ('> > ') would sit between the words of a sentence that runs over a line break
    .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
    // superscripts and subscripts stay marked: '10³' is not 10, and a footnote never joins a number
    .replace(/[\u00B2\u00B3\u00B9\u2070\u2074-\u207B]+/g, (run) => '^' + run.normalize('NFKC'))
    .replace(/[\u2080-\u208B]+/g, (run) => '_' + run.normalize('NFKC'))
    .replace(/[\u2460-\u24FF\u2776-\u2793]/g, ' ')
    // NFKC would turn 5½ into 51⁄2, so fractions are left out of it
    .split(FRACTION).map((part, i) => (i % 2 ? part : part.normalize('NFKC'))).join('')
    .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, '')
    .replace(/[\u2018-\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\p{Pd}\u2212\u02D7\u2796]/gu, '-')
    // bounded, so a page of brackets stays fast; a space, so a dropped image joins nothing
    .replace(/!\[[^\[\]]{0,1000}\]\([^()]{0,2000}\)/g, ' ')
    .replace(/\[([^\[\]]{0,1000})\]\([^()]{0,2000}\)/g, '$1')
    .replace(/(?<=\d)\*\*(?=[-+]?\d)/g, '^')
    .replace(/[*`\\]+/g, (run, at, all) => (isWord(all, at - 1) && isWord(all, at + run.length) ? ' ' : ''))
    .replace(/[|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Same length as the input (only U+0130 would grow), so indexes carry over.
const lower = (s) => s.split('\u0130').map((p) => p.toLowerCase()).join('\u0130').replace(/\u03C2/g, '\u03C3');

// Exact decimal string: no commas, no leading zeros, no trailing decimal zeros.
function canonNum(s) {
  const [int, frac = ''] = s.replace(/,/g, '').split('.');
  const f = frac.replace(/(?<!0)0+$/, '');
  return (int.replace(/^0+(?=\d)/, '') || '0') + (f ? '.' + f : '');
}

// Is the mark after a number a footnote ('$24,500^2', '24,500^1') and not a power ('100^2', '1,000^3')? Only the way an amount is
// written tells: a $ before it, or thousands commas with a mark that is not a square or a cube.
function footnoted(s, start, end, raw) {
  if (Number(raw.split('.')[0].replace(/,/g, '')) < 100) return false;
  return s[start - 1] === '$' || (raw.includes(',') && !/^\^[23](?!\d)/.test(s.slice(end, end + 3)));
}

// The number whose digits begin at `start` and run (with inner . and ,) to `end`, or null when it is not a figure.
function tokenAt(s, start, end) {
  if (end - start > 100 || isWord(s, start - 1)) return null;
  // '.5' is a decimal, not 5
  if (s[start - 1] === '.' && s[start - 2] !== '.' && !isWord(s, start - 2)) return null;
  const raw = s.slice(start, end);
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(raw)) return null;
  // a power or an index is no figure
  if (/[\^_][-+]?$/.test(s.slice(Math.max(0, start - 2), start))) return null;
  if (/\d[eE][+-]$/.test(s.slice(Math.max(0, start - 3), start))) return null;   // the 6 of 3.5E-6
  if (s[end] === '^' && !footnoted(s, start, end, raw)) return null;
  if (OVER.test(s.slice(Math.max(0, start - 4), start)) || UNDER.test(s.slice(end, end + 4))) return null;
  MIXED.lastIndex = end;
  if (MIXED.test(s) || TIMES_TEN.test(s.slice(end, end + 12))) return null;
  if (FRACTION.test(s.slice(end, end + 2).trimStart().charAt(0))) return null;
  const letters = /\p{L}+/uy;
  letters.lastIndex = end;
  const run = letters.exec(s);
  if (run && !UNITS.has(run[0].toLowerCase())) return null;
  const sign = s[start - 1] === '$' ? start - 2 : start - 1;
  const negative = s[sign] === '-' && !isWord(s, sign - 1);
  return { start: negative ? sign : start, from: start, end, canon: canonNum(raw), negative };
}

// One pass over the page; only the tokens `keep` accepts are collected.
function numberTokens(s, keep) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (!isDigit(s[i])) continue;
    let end = i + 1;
    while (isDigit(s[end]) || ((s[end] === '.' || s[end] === ',') && isDigit(s[end + 1]))) end++;
    const token = tokenAt(s, i, end);
    if (token && keep(token)) out.push(token);
    i = end - 1;
  }
  return out;
}

// Every (also overlapping) place of needle in hay that stands on edges. KMP: linear on any input.
function places(page, hay, needle) {
  const back = [0];
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k && needle[i] !== needle[k]) k = back[k - 1];
    if (needle[i] === needle[k]) k++;
    back[i] = k;
  }
  const out = [];
  for (let i = 0, k = 0; i < hay.length; i++) {
    while (k && hay[i] !== needle[k]) k = back[k - 1];
    if (hay[i] === needle[k]) k++;
    if (k === needle.length) {
      const start = i + 1 - k;
      if (isEdge(page, start) && isEdge(page, i + 1)) out.push({ start, end: i + 1 });
      k = back[k - 1];
    }
  }
  return out;
}

// { neg, canon, percent, dollars } when the value is one number, else null.
function numericValue(value) {
  let s = typeof value === 'string' ? value.trim().replace(/^\u2212/, '-') : '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    s = String(value);
    const e = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
    if (e) {
      const digits = e[2] + (e[3] || '');
      const point = 1 + Number(e[4]);
      s = e[1] + (point <= 0 ? '0.' + '0'.repeat(-point) + digits : digits.padEnd(point, '0'));
    }
  }
  const m = /^(-?)\$?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)%?$/.exec(s);
  return m ? { neg: m[1] === '-', canon: canonNum(m[2]), percent: s.endsWith('%'), dollars: s.includes('$') } : null;
}

// Does what surrounds [from, end) fit? '1.5 million' is not 1.5, '7.65%' is not 7.65 USD, '$5' is not 5%.
// `num` is null for a text value, which only has the scale word to fit.
function fits(page, from, end, num, value, unit) {
  MARK.lastIndex = end;
  if (MARK.test(page)) end = MARK.lastIndex;
  SCALE.lastIndex = end;
  const scale = SCALE.exec(page);
  if (scale && !isWord(page, SCALE.lastIndex) && !new RegExp(`\\b${scale[1]}s?\\b`, 'i').test(`${unit} ${value}`)) return false;
  if (!num) return true;
  if (num.dollars && page[from - 1] !== '$') return false;
  return PERCENT.test(page.slice(end, end + 12)) ? num.percent || PERCENT_UNIT.test(unit) : !num.percent;
}

// Is the token one side of a range or of a longer number, as in '800-829-1040'?
const joined = (page, t) => /\d-\$?$/.test(page.slice(Math.max(0, t.from - 3), t.from)) || /^-\$?\d/.test(page.slice(t.end, t.end + 3));

// The slice around [start, end): up to 60 characters each side, at most 300, never half a word.
function excerptAround(page, start, end) {
  end = Math.min(end, start + 300);
  const room = 300 - (end - start);
  let before = Math.min(60, start);
  let after = Math.min(60, page.length - end);
  if (before + after > room) {
    before = Math.min(before, Math.max(Math.floor(room / 2), room - after));
    after = Math.min(after, room - before);
  }
  let from = start - before;
  let to = end + after;
  if (from > 0 && page[from - 1] !== ' ') {
    const space = page.slice(from, start).indexOf(' ');
    from = space < 0 ? start : from + space + 1;
  }
  if (to < page.length && page[to] !== ' ') {
    const space = page.slice(end, to).lastIndexOf(' ');
    to = space < 0 ? end : end + space;
  }
  return page.slice(from, to);
}

function findFigure({ text, value, quote, unit } = {}) {
  const page = normalizeText(text);
  const num = numericValue(value);
  const word = num || (typeof value === 'number' ? '' : lower(normalizeText(value)));
  const excerpts = (list) => list.slice(0, 3).map((p) => excerptAround(page, p.start, p.end));
  const fail = (why, near = [], count = 0) => ({ ok: false, why, near, count });
  const found = (p) => ({ ok: true, excerpt: excerptAround(page, p.start, p.end) });
  if (!word) return fail('value-not-on-page');

  const hay = lower(page);
  const said = String(unit || '');
  const hits = () => (num
    ? numberTokens(page, (t) => t.canon === num.canon && t.negative === num.neg && fits(page, t.from, t.end, num, '', said))
    : places(page, hay, word).filter((p) => !/[\d%]/.test(page[p.end - 1]) || fits(page, p.start, p.end, null, word, said)));
  // too common to be looked for on its own
  const tooShort = num ? num.canon.split('.')[0].length < 3 : word.length < 8;

  if (quote === undefined || quote === null || quote === '') {
    if (tooShort) return fail('quote-needed');
    const all = hits();
    if (!all.length) return fail('value-not-on-page');
    if (all.length > 1) return fail('value-many', excerpts(all), all.length);
    return num && joined(page, all[0]) ? fail('quote-needed', excerpts(all), 1) : found(all[0]);
  }

  const q = normalizeText(quote);
  if (q.length < 8 || q.length > 300) return fail('quote-length');
  const quoted = places(page, hay, lower(q));
  const all = hits();
  // both lists are in page order, so one pass finds the first quote place holding the value
  let i = 0;
  for (const place of quoted) {
    while (i < all.length && all[i].start < place.start) i++;
    if (i < all.length && all[i].end <= place.end) return found(place);
  }
  return fail(quoted.length ? 'value-not-in-quote' : 'quote-not-on-page', tooShort ? [] : excerpts(all));
}

function textHash(text) {
  return crypto.createHash('sha256').update(String(text === null || text === undefined ? '' : text)).digest('hex');
}

module.exports = { normalizeText, findFigure, textHash };
