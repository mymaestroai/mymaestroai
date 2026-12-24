'use strict';
// Done-means checks for a hand-off report (pure, no I/O).

const MAX_ITEMS = 10, MAX_ITEM = 300, MAX_TEXT = 3000;

const STOP_WORDS = new Set(['a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'from', 'by', 'at', 'is', 'are', 'it', 'its', 'this', 'that', 'then', 'new', 'next', 'part', 'piece', 'step', 'again', 'continue', 'resume']);

// One condition per line; bullets and numbers dropped, whitespace folded, blank lines skipped.
function parseItems(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  if (text.length > MAX_TEXT) throw new Error(`Keep the done_means text to at most ${MAX_TEXT} characters.`);
  const lines = text.split(/\r\n?|\n/);
  const out = [];
  for (const raw of lines) {
    let line = raw.trim();
    if (line === '') continue;
    line = line.replace(/^(-|\*|\u2022)\s+/, '').replace(/^\d+[.)]\s+/, '').trim().replace(/\s+/g, ' ');
    if (line === '') continue;
    if (line.length > MAX_ITEM) throw new Error(`Keep each done_means condition to at most ${MAX_ITEM} characters.`);
    out.push(line);
  }
  if (out.length > MAX_ITEMS) throw new Error(`Give at most ${MAX_ITEMS} done_means conditions, one per line.`);
  return out;
}

// A line answers a condition: optional leading spaces and * _ ` marks, then a number 1..count,
// then one of . ) : or a space, then optional marks and spaces, then one of the answer words
// (longest first, any case). "met" must end the line or be followed by one of : - , ; . (
// or an en or em dash; the other words just must not run on into a letter or a digit.
const ANSWER_RE = /^\s*[*_`\s]*(\d{1,7})\s*[.): ]\s*[*_`\s]*(not met|unmet|partly met|not checked|met)(?=[^a-z0-9]|$)/i;
const MET_TAIL_RE = /^\s*[*_`\s]*[:\-(),;.(]|\s*[*_`\s]*[\u2013\u2014]/;

function readAnswers(count, texts) {
  const answers = new Map();
  if (!Number.isInteger(count) || count < 1) return answers;
  if (!Array.isArray(texts)) return answers;
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const raw of text.split(/\r\n?|\n/)) {
      // Leading spaces, bullets and * _ ` marks come off before the number.
      const bare = raw.replace(/^[ \t]*[-*`\u2022\s]*/, '');
      const m = ANSWER_RE.exec(bare);
      if (!m) continue;
      const n = Number(m[1]);
      if (n < 1 || n > count) continue;
      const phrase = m[2].toLowerCase();
      const tail = bare.slice(m[0].length);
      let met;
      if (phrase === 'met') {
        // "met" needs the line to end or one of : - , ; . ( or a dash right after (marks and spaces allowed).
        if (tail !== '' && !MET_TAIL_RE.test(tail)) continue;
        met = true;
      } else if (phrase === 'not met' || phrase === 'unmet') met = false;
      else met = false; // partly met and not checked do not count as met
      answers.set(n, { met });
    }
  }
  return answers;
}

// One line per condition, dropping only its own closing full stop.
const tidy = (item) => item.replace(/\.$/, '');

function summary(items, texts, who) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const answers = readAnswers(items.length, texts);
  const total = items.length;
  if (answers.size === 0) {
    const one = total === 1;
    return {
      met: 0, total,
      line: one
        ? `Done means: the report doesn't answer the condition, so it doesn't count as met. Check it yourself or ask agent "${who}".`
        : `Done means: the report doesn't answer any of the ${total} conditions, so none counts as met. Check them yourself or ask agent "${who}".`,
    };
  }
  const met = [];
  const notMet = [];
  const notAnswered = [];
  for (let i = 1; i <= total; i++) {
    const answer = answers.get(i);
    if (!answer) notAnswered.push(i);
    else if (answer.met === true) met.push(i);
    else notMet.push(i);
  }
  let line = `Done means, by agent "${who}"'s own account: ${met.length} of ${total} met.`;
  if (notMet.length > 0) line += ` Not met: ${notMet.map((i) => `${i}. ${tidy(items[i - 1])}`).join('; ')}.`;
  if (notAnswered.length > 0) line += ` Not answered: ${notAnswered.map((i) => `${i}. ${tidy(items[i - 1])}`).join('; ')}.`;
  if (met.length < total) {
    if (notAnswered.length > 0) line += ` Unanswered conditions don't count as met.`;
    line += ` Hand the rest back or tell the person you work for.`;
  }
  return { met: met.length, total, line };
}

// The lines the target's message gets.
function instructions(items) {
  return [
    'Done means:',
    ...items.map((item, i) => `${i + 1}. ${item}`),
    'Check your work against each one before you end. End your final report with one line per condition: "1. met: how you checked it" or "1. not met: what is missing". If you did not check one, it is not met.',
  ];
}

function wordsOf(topic) {
  const out = new Set();
  for (const word of String(topic == null ? '' : topic).toLowerCase().match(/\p{L}+|\p{N}+/gu) || []) {
    if (STOP_WORDS.has(word)) continue;
    out.add(word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
  }
  return out;
}

// The most similar open hand-off, or null.
function similarOpen({ topic, target, project, continues } = {}, openList) {
  if (!Array.isArray(openList)) return null;
  const words = wordsOf(topic);
  if (words.size === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const item of openList) {
    if (!item || !item.id) continue;
    if (continues != null && item.id === continues) continue;
    const other = wordsOf(item.topic);
    if (other.size === 0) continue;
    const shared = [];
    for (const word of words) if (other.has(word)) shared.push(word);
    // Both sides need at least 2 words, or be exactly equal after cleaning.
    const equal = words.size === other.size && shared.length === words.size;
    if (words.size < 2 && !equal) continue;
    // Numbers count as words: when both sides hold numbers and share none, never similar.
    const aNumbers = [...words].filter((w) => /\p{N}/u.test(w));
    const bNumbers = [...other].filter((w) => /\p{N}/u.test(w));
    const shareNumber = aNumbers.some((w) => other.has(w));
    if (aNumbers.length > 0 && bNumbers.length > 0 && !shareNumber) continue;
    const union = new Set([...words, ...other]).size;
    const score = shared.length / union;
    const sameTarget = target != null && target !== '' && item.target != null && item.target === target;
    const sameProject = project != null && project !== '' && item.project != null && item.project === project;
    const similar = score >= 0.6 || (sameTarget && sameProject && score >= 0.4);
    if (similar && score > bestScore) {
      bestScore = score;
      best = { id: item.id, target: item.target, topic: item.topic };
    }
  }
  return best;
}

function similarWarning(hit) {
  return `Already open: ${hit.id} to ${hit.target}, "${hit.topic}", looks like the same work. If it is, cancel one with hand_off_cancel, or send what is new with hand_off_note.`;
}

module.exports = {
  MAX_ITEMS, MAX_ITEM, MAX_TEXT,
  parseItems, readAnswers, summary, instructions, similarOpen, similarWarning,
};