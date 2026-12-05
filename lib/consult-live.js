'use strict';
/**
 * consult-live.js — the questions agents asked each other that are being answered RIGHT NOW.
 *
 * A consultation that is waiting in the queue is already kept (lib/consult-queue). One that has started running its answering
 * turn lives only in memory: a restart cuts it off and the asker never hears back. This small file store keeps a note of each
 * running one (begin when its turn starts, end when it returns, fails or is stopped), so that after a restart the leftovers can
 * be asked again (resumeLeftovers) through the ordinary queue, with the same agent on the same configured model, at most 3 times.
 *
 * Pure: the data folder is injected; nothing here knows about the chat or the agents.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE_NAME = 'consult-live.json';
const MAX_TRIES = 3;
const MAX_ENTRIES = 200;   // a leak guard: more than this many questions running at once is not real

class ConsultLive {
  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (!dataDir) throw new Error('consult-live needs a data folder');
    this.dataDir = dataDir; this.file = path.join(dataDir, FILE_NAME); this.now = now;
    this.entries = [];
    this._load();
  }
  _load() {
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (d && Array.isArray(d.entries)) this.entries = d.entries.filter(e => e && typeof e.id === 'string'); } catch { /* first run, or unreadable: nothing was running */ }
  }
  _save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ entries: this.entries }, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('[consult-live] save failed:', e.message); }
  }

  /** A consultation started running its answering turn. -> its id (hand it to end()). `tries` counts earlier resumes of the same question. */
  begin({ from, to, prompt, model, callerKind = null, member = false, project = null, tries = 0 } = {}) {
    const id = 'cl-' + crypto.randomBytes(4).toString('hex');
    this.entries.push({ id, from: String(from || ''), to: String(to || ''), prompt: String(prompt || ''), model: typeof model === 'string' && model ? model : null,
      callerKind: callerKind ? String(callerKind) : null, ...(member === true ? { member: true } : {}), ...(typeof project === 'string' && project ? { project } : {}),
      startedAt: new Date(this.now()).toISOString(), tries: Math.max(0, Number(tries) || 0) });
    while (this.entries.length > MAX_ENTRIES) this.entries.shift();
    this._save();
    return id;
  }
  /** It returned, failed or was stopped: forget it. */
  end(id) {
    const n = this.entries.length;
    this.entries = this.entries.filter(e => e.id !== id);
    if (this.entries.length !== n) this._save();
  }
  list() { return this.entries.map(e => ({ ...e })); }
  /** Everything still noted (the leftovers of a restart), and clear it. */
  take() {
    const all = this.list();
    if (all.length) { this.entries = []; this._save(); }
    return all;
  }
}

/**
 * Should a leftover question be asked again? -> 'enqueue', or the plain reason it is not.
 * deps: autoResume() -> bool, agentExists(name) -> bool, modelOf(agent) -> configured model | null, maxTries (default 3).
 */
function resumeDecision(entry, deps = {}) {
  const max = deps.maxTries !== undefined ? deps.maxTries : MAX_TRIES;
  if (!entry || !entry.from || !entry.to || !entry.prompt) return 'the note is incomplete';
  if (deps.autoResume && !deps.autoResume()) return 'automatic resume is switched off';
  if ((Number(entry.tries) || 0) >= max) return `it was already asked again ${max} times`;
  if (entry.callerKind === 'hand_off' || entry.callerKind === 'schedule') return `the ${entry.callerKind === 'hand_off' ? 'hand-off' : 'scheduled task'} that asked resumes by itself and asks again`;
  const exists = deps.agentExists || (() => true);
  if (!exists(entry.to)) return `${entry.to} no longer exists`;
  if (!exists(entry.from)) return `${entry.from} no longer exists`;
  const model = deps.modelOf ? deps.modelOf(entry.to) : null;
  if (!model) return `the model of ${entry.to} is not known`;
  if (!entry.model || model !== entry.model) return `${entry.to}'s model is not the one that was answering`;
  return 'enqueue';
}

/**
 * Start-up: take the leftovers, ask again those that may be. enqueue(fields) -> { ok } adds a job to the consult queue; log(line) gets one
 * plain line per question. -> { enqueued, skipped }.
 */
function resumeLeftovers({ live, enqueue, deps = {}, log = () => {} }) {
  let enqueued = 0, skipped = 0;
  for (const e of live.take()) {
    let why;
    try { why = resumeDecision(e, deps); } catch (err) { why = `it could not be checked (${err.message})`; }
    if (why !== 'enqueue') { skipped++; log(`question from ${e.from || '?'} to ${e.to || '?'} cut short by the restart was not asked again: ${why}.`); continue; }
    let r;
    try { r = enqueue({ from: e.from, to: e.to, prompt: e.prompt, member: e.member === true, project: e.project || null, expectModel: e.model, resumed: true, tries: (Number(e.tries) || 0) + 1 }); }
    catch (err) { r = { ok: false, reason: err.message }; }
    if (r && r.ok) { enqueued++; log(`question from ${e.from} to ${e.to} cut short by the restart is asked again (try ${(Number(e.tries) || 0) + 1} of ${deps.maxTries !== undefined ? deps.maxTries : MAX_TRIES}).`); }
    else { skipped++; log(`question from ${e.from} to ${e.to} cut short by the restart could not be queued again: ${(r && r.reason) || 'unknown reason'}.`); }
  }
  return { enqueued, skipped };
}

let _inst = null;
function getConsultLive(dataDir) { if (!_inst) _inst = new ConsultLive({ dataDir: dataDir || path.join(__dirname, '..', 'data') }); return _inst; }

module.exports = { ConsultLive, getConsultLive, resumeDecision, resumeLeftovers, MAX_TRIES, FILE_NAME };
