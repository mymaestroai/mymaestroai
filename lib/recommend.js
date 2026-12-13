'use strict';
/**
 * recommend.js: the recommendation every approval card carries ({ choice, label, why } or null). Pure: no data/ access.
 *
 *   clean(rec, options, { yesLabel, noLabel, fixed })  -> { choice, label, why } | null
 *       choice is matched case-insensitively and trimmed against options[]; an unknown choice gives null. choice becomes the
 *       option's own spelling. label is the words on the button the person sees: on a fixed change card 'Confirm' shows
 *       yesLabel and 'Cancel' shows noLabel; otherwise label = choice. why is one plain sentence, whitespace collapsed, at most
 *       WHY_MAX characters (cut at a word boundary with an ellipsis).
 *   fromYesNo(value, why, { yes, no, options, yesLabel, noLabel, fixed }) -> clean(...)
 *       an agent tool on a confirm card passes 'yes' | 'no': yes = the card's action button, no = the safe button.
 *       Anything else gives null.
 *   cleanWhy(text) -> string
 *   WHY_MAX = 200
 *
 * Shared by lib/sdk-chat.js (runAskUser) and the agent tools. The pages draw it with lib/ui-recommend.js.
 */

const WHY_MAX = 200;

function cleanWhy(text) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (s.length <= WHY_MAX) return s;
  const room = s.slice(0, WHY_MAX - 1);
  const sp = room.lastIndexOf(' ');
  const cut = sp > WHY_MAX * 0.5 ? room.slice(0, sp) : room;
  return cut.replace(/[\s.,;:!?-]+$/, '') + '…';
}

function clean(rec, options, opts = {}) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (typeof rec.choice !== 'string') return null;
  const want = rec.choice.trim().toLowerCase();
  if (!want) return null;
  const list = (Array.isArray(options) ? options : []).map(o => (o && typeof o === 'object' ? o.label : o)).filter(o => typeof o === 'string');
  // A question without options (an open question): the recommendation is the agent's own short answer; no button to mark.
  if (!list.length) { const free = cleanWhy(rec.choice).slice(0, 120); return free ? { choice: free, label: free, why: cleanWhy(rec.why) } : null; }
  const choice = list.find(o => o.trim().toLowerCase() === want);
  if (choice === undefined) return null;
  const o = opts && typeof opts === 'object' ? opts : {};
  let label = choice.trim();
  if (o.fixed === true) {
    if (label === 'Confirm' && typeof o.yesLabel === 'string' && o.yesLabel.trim()) label = o.yesLabel.trim();
    else if (label === 'Cancel' && typeof o.noLabel === 'string' && o.noLabel.trim()) label = o.noLabel.trim();
  }
  return { choice: choice.trim(), label, why: cleanWhy(rec.why) };
}

function fromYesNo(value, why, o = {}) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  const opt = o && typeof o === 'object' ? o : {};
  const choice = v === 'yes' ? opt.yes : v === 'no' ? opt.no : null;
  if (typeof choice !== 'string' || !choice) return null;
  return clean({ choice, why }, opt.options, opt);
}

module.exports = { clean, fromYesNo, cleanWhy, WHY_MAX };
