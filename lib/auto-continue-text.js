'use strict';
/**
 * auto-continue-text.js — the quiet line a continued reply piece starts with ("_Still working: picked up again after 200 steps._",
 * made by autoContinueLine() in sdk-chat.js). Summary lines, previews and report sentences skip it; the saved text and the chat
 * bubbles keep it. The pages carry the same regex inside autoFirstLine (ui-auto-turns.js, between its markers).
 */
const AUTO_CONTINUE_RE = /^_Still working: picked up again after [\d,]+ steps\._\s*/;
/** The text without its leading quiet line (leading blank space first); any other text comes back unchanged. */
function stripQuietLine(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/^\s+/, '').replace(AUTO_CONTINUE_RE, '');
}
module.exports = { AUTO_CONTINUE_RE, stripQuietLine };
