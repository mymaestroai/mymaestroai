'use strict';
/**
 * model-awareness: every turn tells the agent the model it actually runs on.
 *
 * The system prompt names the CONFIGURED model, and a resumed Claude-client session never sees a fresh system
 * prompt. A turn can run on another model (Auto pick, plan-limit fallback), and after a switch the agent may still
 * trust its own earlier replies ("I am on X"). So each turn's message starts with one <runtime_model> line built
 * here: the model this turn runs on, the set model when it differs, the last switch (within 7 days) or, failing
 * that, the model the previous turn ran on.
 * State: data/model-awareness.json { agents: { <name>: { lastRun: { model, at }, lastSwitch: { from, to, at } } } }.
 */

const fs = require('fs');
const path = require('path');

const SWITCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function fmtTime(ms, timeZone) {
  const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  if (timeZone) {
    try { return new Intl.DateTimeFormat('en-US', { ...opts, timeZone }).format(new Date(ms)); } catch {}
  }
  return new Intl.DateTimeFormat('en-US', opts).format(new Date(ms));
}

function createModelAwareness({ file, now = () => Date.now(), log = () => {} } = {}) {
  if (!file) throw new Error('model-awareness: file is required');

  function load() {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (s && typeof s === 'object' && s.agents && typeof s.agents === 'object' && !Array.isArray(s.agents)) return s;
    } catch {}
    return { agents: {} };
  }
  function save(state) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(tmp, file);
    } catch (e) { log(`[model-awareness] could not save state: ${e.message}`); }
  }
  function entry(state, agent) {
    const a = state.agents[agent];
    if (a && typeof a === 'object') return a;
    return (state.agents[agent] = {});
  }

  /** The agent's set model changed from `from` to `to`. */
  function noteSwitch(agent, from, to) {
    if (!agent || from === to) return;
    const state = load();
    entry(state, agent).lastSwitch = { from: from || null, to: to || null, at: now() };
    save(state);
  }

  /** A turn ran (or is about to run) on `model`. */
  function record(agent, model) {
    if (!agent || !model) return;
    const state = load();
    entry(state, agent).lastRun = { model, at: now() };
    save(state);
  }

  /** The one <runtime_model> line for this turn (no trailing newline). Does not write. */
  function line(agent, { model, configured, timeZone, ephemeral } = {}) {
    let out = `<runtime_model>This turn runs on ${model}.`;
    if (!ephemeral) {
      if (configured && configured !== model) out += ` Your set model is ${configured}; this turn uses ${model} instead.`;
      const a = load().agents[agent] || {};
      const sw = a.lastSwitch; const lr = a.lastRun;
      const target = configured || model;
      const t = now();
      if (sw && sw.to === target && typeof sw.at === 'number' && t - sw.at <= SWITCH_WINDOW_MS && t - sw.at >= -SWITCH_WINDOW_MS) {
        out += ` You were switched from ${sw.from} to ${sw.to} at ${fmtTime(sw.at, timeZone)}.`;
      } else if (lr && lr.model && lr.model !== model) {
        out += ` Your previous turn (at ${fmtTime(lr.at, timeZone)}) ran on ${lr.model}.`;
      }
    }
    out += ' Trust this line over any model named earlier in this conversation, including your own earlier replies.</runtime_model>';
    return out;
  }

  /** The agent was deleted or renamed away: its entry goes. A missing file or entry is nothing to do; never throws. */
  function forget(agent) {
    try {
      if (!agent || !fs.existsSync(file)) return;
      const state = load();
      if (!Object.prototype.hasOwnProperty.call(state.agents, agent)) return;
      delete state.agents[agent];
      save(state);
    } catch (e) { log(`[model-awareness] could not forget ${agent}: ${e.message}`); }
  }

  return { line, record, noteSwitch, forget, load };
}

const LINE_RE = /<runtime_model>[\s\S]*?<\/runtime_model>/;
const TIME_RE = /<local_time\b[^>]*>[\s\S]*?<\/local_time>/;
const REQUEST_OPEN = '<current_request';
// A current request with no text of its own (pictures only) has no <current_request wrapper: annotateForContext puts the hub's
// prefix (the time tag, the runtime_model line, hub_context) as its own text part, which starts with one of these tags.
const PREFIX_OPENS = ['<local_time', '<runtime_model', '<hub_context'];
const isText = (p) => !!p && p.type === 'text' && typeof p.text === 'string';
function isHubPrefix(text) { const t = String(text || '').trim(); return PREFIX_OPENS.some(o => t.startsWith(o)); }

// The hub's prefix (the text before <current_request) with its <runtime_model> line replaced by newLine, or, when it has none
// (a request saved before the line existed), newLine inserted after the <local_time ...>...</local_time> line, else at its start.
function prefixWithLine(prefix, newLine) {
  if (LINE_RE.test(prefix)) return prefix.replace(LINE_RE, () => newLine);
  const t = TIME_RE.exec(prefix);
  if (!t) return `${newLine}\n${prefix}`;
  const end = t.index + t[0].length;
  if (prefix[end] === '\n') return `${prefix.slice(0, end + 1)}${newLine}\n${prefix.slice(end + 1)}`;
  return `${prefix.slice(0, end)}\n${newLine}${end < prefix.length ? '\n' : ''}${prefix.slice(end)}`;
}
// One text with a <current_request: only the part before it changes; everything from <current_request on is kept as it was.
function textWithLine(text, newLine) {
  const at = text.indexOf(REQUEST_OPEN);
  if (at === -1) return text;
  return prefixWithLine(text.slice(0, at), newLine) + text.slice(at);
}

/**
 * replaceLine(content, newLine): a gateway recovery call carries the line built for the original call; this puts newLine in the
 * hub's prefix of the current request instead (annotateForContext, lib/sdk-chat.js), never in what the person wrote. The prefix is
 * the text before the first <current_request: in a string; in an array of parts, in the first text part that contains
 * <current_request, or, when an earlier text part comes first (the prefix as its own part), that whole part. In the prefix an
 * existing <runtime_model>...</runtime_model> is replaced; with none, newLine + "\n" is inserted after the <local_time> line, or at
 * the start. Text from <current_request on is never touched. The same shape comes back, as a copy (the input is never changed).
 * A parts array with no <current_request whose first text part is the hub's prefix (a pictures-only request): that whole part is the
 * prefix. Any other content with no <current_request (a string, or parts not starting with the hub's prefix) comes back as it was.
 */
function replaceLine(content, newLine) {
  if (typeof newLine !== 'string' || !newLine) return content;
  if (typeof content === 'string') {
    const out = textWithLine(content, newLine);
    return out === content ? content : out;
  }
  if (!Array.isArray(content)) return content;
  const k = content.findIndex(p => isText(p) && p.text.includes(REQUEST_OPEN));
  const j = content.findIndex(isText);
  if (k === -1) {   // pictures only: the prefix is its own part, with no <current_request after it
    if (j === -1 || !isHubPrefix(content[j].text)) return content;
    const out = content.slice();
    out[j] = { ...content[j], text: prefixWithLine(content[j].text, newLine) };
    return out;
  }
  const out = content.slice();
  if (j < k) out[j] = { ...content[j], text: prefixWithLine(content[j].text, newLine) };   // the prefix is its own part
  else out[k] = { ...content[k], text: textWithLine(content[k].text, newLine) };
  return out;
}

/**
 * findCurrentRequest(messages): the index of the current request in a saved message list (a gateway recovery call), or -1: the
 * LAST user message that contains <current_request (a string, or any text part), or, for a pictures-only request, whose first text
 * part is the hub's prefix (annotateForContext). The hub's later continuation messages ("Your last generation was interrupted...")
 * have neither and are skipped.
 */
function findCurrentRequest(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') { if (c.includes(REQUEST_OPEN)) return i; continue; }
    if (!Array.isArray(c)) continue;
    if (c.some(p => isText(p) && p.text.includes(REQUEST_OPEN))) return i;
    const first = c.find(isText);
    if (first && isHubPrefix(first.text)) return i;
  }
  return -1;
}

let singleton = null;
function getModelAwareness() {
  if (!singleton) singleton = createModelAwareness({ file: path.join(__dirname, '..', 'data', 'model-awareness.json'), log: (...a) => console.log(...a) });
  return singleton;
}

module.exports = { createModelAwareness, getModelAwareness, replaceLine, findCurrentRequest };
