'use strict';
// Real-work samples: the owner's own recent typed requests to one agent, read from the hub's chat file
// (data/conversations/<agent>.jsonl, one JSON line per message). Pure functions; no hub code is loaded.
//
// Rule used (the hub marks its own lines, see lib/sdk-chat.js appendConversationLog callers, 'logMeta' near "Log user message",
// and lib/chat-history.js hubInfoOf):
//   1. role must be 'user'.
//   2. A line with an `origin` (job notices, hand-offs, scheduled tasks, consultations, compression, mail/web watchers...),
//      `by: 'program'`, an `interjection`, `ask`, or `tiger_team` is the hub's or another agent's: dropped.
//   3. `by: 'person'` is the hub's explicit mark of a person's typed line, and `user` is who typed it (the authenticated account
//      id, or 'owner' on an install without accounts; written by the hub from the route, never the request body). A line is kept
//      only when by === 'person' AND user === the agent's owner id. Unmarked (older) lines and lines without `user` are skipped,
//      because a member's line cannot be told from the owner's without it.
//   4. The prefix check (text starting with '[' + Job, Job finished, Job report, Hand-off, Scheduled task, Resumed, Context
//      compression, Consultation, From agent) is applied as a second guard.
const fs = require('fs');

const PERSON = 'person';   // the hub's mark of a typed line (a constant: the add-on is not one of the hub's origin-reading sites)
const MAX_SAMPLES = 5;
const MAX_CHARS = 4000;
const MIN_CHARS = 10;
const MAX_READ = 8 * 1024 * 1024;
const HUB_PREFIX_RE = /^\s*\[(?:Job(?: finished| report| ended)?|Hand-off|Scheduled task|Resumed|Context compression|Consultation|From agent)\b/i;

function textOf(e) {
  if (typeof e.content === 'string') return e.content;
  if (Array.isArray(e.content)) return e.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  return '';
}

// true when one parsed history entry is a message the owner (ownerId) typed.
function ownerTyped(e, ownerId) {
  if (!e || typeof e !== 'object' || e.role !== 'user') return false;
  if (typeof ownerId !== 'string' || !ownerId) return false;
  if (e.origin) return false;
  if (e.interjection || e.ask || e.tiger_team) return false;
  if (e.by !== PERSON || e.user !== ownerId) return false;
  return !HUB_PREFIX_RE.test(textOf(e));
}

// The newest `max` owner-typed requests, newest first, as plain text cut to 4000 characters.
function extractSamples(file, ownerId, max = MAX_SAMPLES) {
  if (typeof ownerId !== 'string' || !ownerId) return [];
  let raw = '';
  try {
    const size = fs.statSync(file).size;
    if (size <= MAX_READ) raw = fs.readFileSync(file, 'utf8');
    else {
      const fd = fs.openSync(file, 'r');
      try { const b = Buffer.alloc(MAX_READ); fs.readSync(fd, b, 0, MAX_READ, size - MAX_READ); raw = b.toString('utf8'); } finally { fs.closeSync(fd); }
    }
  } catch { return []; }
  const lines = raw.split('\n');
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    if (!lines[i].trim()) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (!ownerTyped(e, ownerId)) continue;
    const text = textOf(e).trim();
    if (text.length < MIN_CHARS) continue;
    out.push(text.slice(0, MAX_CHARS));
  }
  return out;
}

module.exports = { extractSamples, ownerTyped, HUB_PREFIX_RE, MAX_SAMPLES, MAX_CHARS, MIN_CHARS };

// ---- the fixed tool list a sample is replayed with: shown to the model, never run ----------------------
const NOT_RUN = 'Not run: this is a trial, tools are switched off.';
const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const SAMPLE_TOOLS = [
  fn('read_file', 'Read a text file.', { path: { type: 'string', description: 'File path' } }, ['path']),
  fn('list_files', 'List the files and folders in a folder.', { path: { type: 'string', description: 'Folder path' } }, ['path']),
  fn('search_web', 'Search the web and return the top results.', { query: { type: 'string', description: 'Search words' } }, ['query']),
  fn('run_command', 'Run a shell command and return its output.', { command: { type: 'string', description: 'The command line' } }, ['command']),
  fn('send_message', 'Send a message to a person or another agent.', { to: { type: 'string', description: 'Who gets it' }, message: { type: 'string', description: 'The text' } }, ['to', 'message']),
];

// A recorder: every call is answered with NOT_RUN and written down (name + arguments cut to 300 characters). Nothing is executed.
function makeRecorder() {
  const calls = [];
  const exec = (name, args) => {
    let a = typeof args === 'string' ? args : JSON.stringify(args === undefined ? {} : args);
    calls.push({ name: SAMPLE_TOOLS.some((t) => t.function.name === name) ? name : 'other', args: String(a).slice(0, 300) });
    return { ok: true, output: NOT_RUN };
  };
  return { exec, calls };
}

module.exports.SAMPLE_TOOLS = SAMPLE_TOOLS;
module.exports.NOT_RUN = NOT_RUN;
module.exports.makeRecorder = makeRecorder;
module.exports.MAX_SAMPLE_STEPS = 6;
