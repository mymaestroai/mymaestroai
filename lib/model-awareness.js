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

/**
 * replaceLine(content, newLine): the first <runtime_model>...</runtime_model> in a message's content replaced by newLine
 * (a gateway recovery call carries the line built for the original call). content is a string or an array of parts; the
 * same shape comes back, as a copy (the input is never changed). No line in it: the content comes back as it was.
 */
function replaceLine(content, newLine) {
  if (typeof newLine !== 'string') return content;
  if (typeof content === 'string') return LINE_RE.test(content) ? content.replace(LINE_RE, () => newLine) : content;
  if (!Array.isArray(content)) return content;
  const i = content.findIndex(p => p && p.type === 'text' && typeof p.text === 'string' && LINE_RE.test(p.text));
  if (i === -1) return content;
  const out = content.slice();
  out[i] = { ...content[i], text: content[i].text.replace(LINE_RE, () => newLine) };
  return out;
}

let singleton = null;
function getModelAwareness() {
  if (!singleton) singleton = createModelAwareness({ file: path.join(__dirname, '..', 'data', 'model-awareness.json'), log: (...a) => console.log(...a) });
  return singleton;
}

module.exports = { createModelAwareness, getModelAwareness, replaceLine };
