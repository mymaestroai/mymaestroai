'use strict';
// The two agent tool arguments every approval-card tool shares: recommend and recommend_why (design section 4).
// Schema pieces for both tool paths (JSON schema and zod) and the one call that turns the agent's words into the card's
// recommend object (through lib/recommend.js). Pure; no data/ access.

const SENTENCE = 'Give your honest recommendation in recommend and recommend_why, in plain words; say no (or Not now) when leaving it is the better choice.';
const WHY_MAX = 200;
const WHY_DESCRIPTION = `Why you recommend it: one plain sentence, at most ${WHY_MAX} characters. Shown to the person on the card.`;
const YES_NO_DESCRIPTION = 'yes = do what the card asks, no = leave it as it is. Shown to the person on the card.';

/** JSON-schema properties for a confirm-type tool: recommend yes|no. */
function yesNoProps(extraDescription = '') {
  return {
    recommend: { type: 'string', enum: ['yes', 'no'], description: `${extraDescription ? `${extraDescription} ` : ''}Your recommendation: ${YES_NO_DESCRIPTION}` },
    recommend_why: { type: 'string', description: WHY_DESCRIPTION },
  };
}
/** JSON-schema properties when the recommendation is one of a fixed list of words (team_plan) or free text (ask_user). */
function choiceProps(recommendDescription, enumList) {
  const rec = { type: 'string', description: recommendDescription };
  if (Array.isArray(enumList) && enumList.length) rec.enum = enumList.slice();
  return { recommend: rec, recommend_why: { type: 'string', description: WHY_DESCRIPTION } };
}
/** A recommendation that is one word of a fixed list (team_plan's buttons, ask_user's own options): { choice, label, why } or null. */
function forChoice(args, options) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.recommend !== 'string' || !a.recommend.trim()) return null;
    return require('./recommend').clean({ choice: a.recommend, why: a.recommend_why }, options, {});
  } catch { return null; }
}
/** zod shape for the two arguments, from the JSON-schema properties above. required: no .optional(). */
function zodProps(z, props, required = false) {
  const rec = props.recommend;
  let r = Array.isArray(rec.enum) ? z.enum(rec.enum.slice()) : z.string();
  r = r.describe(rec.description);
  let w = z.string().describe(props.recommend_why.description);
  if (!required) { r = r.optional(); w = w.optional(); }
  return { recommend: r, recommend_why: w };
}
/** Adds the sentence to a tool description (once). */
function withSentence(description) {
  const d = String(description || '');
  return d.includes(SENTENCE) ? d : `${d}${d && !/\s$/.test(d) ? ' ' : ''}${SENTENCE}`;
}
/** Adds the two properties to a JSON-schema parameters object (and to required[] when asked). */
function addTo(parameters, props, required = false) {
  Object.assign(parameters.properties, props);
  if (required) {
    parameters.required = Array.isArray(parameters.required) ? parameters.required.slice() : [];
    for (const k of ['recommend', 'recommend_why']) if (!parameters.required.includes(k)) parameters.required.push(k);
  }
  return parameters;
}

/** The card's recommend object for a confirm card, from the agent's yes|no and its why. opts: {yes, no, options, yesLabel, noLabel, fixed}.
 *  Null when the agent gave none or something else. */
function forCard(args, opts) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (a.recommend === undefined || a.recommend === null || a.recommend === '') return null;
    return require('./recommend').fromYesNo(a.recommend, a.recommend_why, opts || {});
  } catch { return null; }
}

/** behaviour_change on/off card: the agent's yes|no (or on|off, read against the action) and why; when it gave none, the change's stored
 *  advice { recommend: 'on'|'off', why }. action: 'on' | 'off'; yesLabel: 'Turn on' | 'Turn off'; noLabel: the safe button. */
function forBehaviour(args, { action, yesLabel, noLabel = 'Leave as is', stored = null } = {}) {
  const opts = { yes: yesLabel, no: noLabel, options: [noLabel, yesLabel] };
  const a = args && typeof args === 'object' ? args : {};
  const v = String(a.recommend == null ? '' : a.recommend).trim().toLowerCase();
  if (v) {
    const word = v === 'on' || v === 'off' ? (v === action ? 'yes' : 'no') : v;
    return require('./recommend').fromYesNo(word, a.recommend_why, opts);
  }
  if (stored && (stored.recommend === 'on' || stored.recommend === 'off')) {
    return require('./recommend').fromYesNo(stored.recommend === action ? 'yes' : 'no', stored.why, opts);
  }
  return null;
}

module.exports = { forChoice, forBehaviour, SENTENCE, WHY_MAX, WHY_DESCRIPTION, YES_NO_DESCRIPTION, yesNoProps, choiceProps, zodProps, withSentence, addTo, forCard };
