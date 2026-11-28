'use strict';
// Agent-authored context compression. The provider never summarises an agent's session: when the
// hub's own threshold is reached (or the agent / owner asks), the hub runs the AGENT's compression turn.
// The agent, who knows what matters, updates its Records with every fact not yet there and writes a
// working brief (a Record) of what to carry forward verbatim. Only in modes 'on' / 'assisted' does the
// hub then open a fresh provider session (Claude) or restart the recent window (gateway models), seeded
// with the Records (brief included), the recent turns verbatim from the transcript archive, and recall
// for everything else. Nothing is lost: the archive keeps every turn.
//
// Modes (agents.json `compaction.mode`, else settings.compactionMode, else 'dry'; local models default
// to 'assisted'):
//   off      - the hub does nothing (the provider's own guard still exists at the very top of the window)
//   dry      - at the threshold the agent writes its brief; nothing is reset; the owner reads it first
//   on       - the agent writes its brief in one turn, then the hub resets
//   assisted - for small models: the hub feeds the recent transcript in slices the model can hold, the
//              agent extracts facts/decisions into its Records from each, then writes the brief from its
//              own extractions on a fixed template; then the hub resets. The agent writes every word.
// Threshold: `compaction.at` (fraction of the context window, else settings.compactionAt, else 0.75;
// local default 0.6).

const fs = require('fs');
const path = require('path');

const DEFAULT_AT = 0.75;
const DEFAULT_MODE = 'dry';
const LOCAL_AT = 0.6;
const LOCAL_MODE = 'assisted';
const MIN_GAP_MS = 60 * 60 * 1000;   // never twice within an hour for the same agent
// A busy agent (another turn running, or a voice call holding hub tasks): the compression run waits for the turn to end and asks
// again, at most BUSY_WAIT_MS in all per run and BUSY_RETRIES refusals per prompt, polling every BUSY_POLL_MS. Giving up is a
// "postponed" run: it does not start the MIN_GAP_MS clock, and a request by the agent or the owner stays for the next turn's end.
const BUSY_WAIT_MS = 20 * 60 * 1000;
const BUSY_RETRIES = 5;
const BUSY_POLL_MS = 2000;
const MODES = ['off', 'dry', 'on', 'assisted'];
const STATE_FILE = process.env.HUB_COMPACTION_FILE || path.join(__dirname, '..', 'data', 'compaction.json');

const BRIEF_FILE = 'working-brief.md';
const HISTORY = 20;          // context readings and compression runs kept per agent (lib/memory-health reads them)
const SAVE_DELAY_MS = 30 * 1000;   // readings are written at most this often
const LOCAL_RE = /^(lmstudio|ollama|omlx|ninfer|local)\//i;

const BRIEF_TEMPLATE = `# Working brief
## Open threads (what is in progress, and its current state)
## Recent decisions (what was decided, and why)
## Pending (what is waiting, on whom, by when)
## Facts I must keep in front of me (numbers, names, dates; verbatim where wording matters)
## The owner's last words (the last three or four messages, quoted verbatim)
## What the owner most wants right now (one line)
## Where to look for the rest (which Records, what to recall)`;

function compressionPrompt({ agent, pct, mode, reason }) {
  const why = reason === 'owner' ? 'The owner asked for a compression now.' : reason === 'agent' ? 'You asked for a compression.' : `Your working context is at ${pct}% of its window.`;
  const tail = (mode === 'on' || mode === 'assisted')
    ? `After you reply, the hub starts you a FRESH session seeded with your Records (this brief included), the most recent turns verbatim from your transcript archive, and recall for everything older. So the brief must hold what you need in front of you; everything else is one recall away.`
    : `This is a DRY RUN: your session will NOT be reset. The owner will read your brief first and decide. Write it exactly as if it were real.`;
  return `[Context compression, from the hub] ${why} You are the expert on what matters here, so you write the carry-forward, not the provider. Do these in order, with your tools:
1. Update your Records (record_write; append where that keeps them tidy) with every fact, number, date, dosage or decision and the reason for it from this session that is not already in them.
2. Write the Record "${BRIEF_FILE}": what you want in front of you when you resume. Open threads and their state; recent decisions and why; what is pending, with whom, and by when; anything you would otherwise have to re-derive. Verbatim where exact wording matters. Include a section "The owner's last words" with the owner's last three or four messages quoted verbatim, and a one-line "What the owner most wants right now". Replace the previous brief if there is one. Overwrite it during THIS turn even if you updated it a moment ago, so it includes everything that happened since.
3. Append to your long-term memory (append_memory) any lesson or standing rule from this session that should outlive it, if it is not already there.
4. Reply with a short list of what you updated and anything you chose to leave to recall.
${tail}`;
}

function assistedPartPrompt({ i, n, chunk }) {
  return `[Context compression, part ${i} of ${n}, from the hub] Below is a slice of your recent transcript. Do ONE thing: use record_write (append=true where that keeps a Record tidy) to add to your Records every fact, number, date, decision and reason in this slice that is not already in your Records. Patient, client or project facts go in that Record; general lessons in a Record named lessons.md. Do not write the brief yet. Reply with one line per Record you changed, or "nothing new".

--- transcript slice ${i}/${n} ---
${chunk}
--- end of slice ---`;
}

function assistedFinalPrompt({ reason, pct }) {
  const why = reason === 'owner' ? 'The owner asked for a compression.' : reason === 'agent' ? 'You asked for a compression.' : `Your working context reached ${pct}% of its window.`;
  return `[Context compression, final step, from the hub] ${why} Your Records are up to date from the slices you just processed. Now write the Record "${BRIEF_FILE}" with record_write, using exactly this template and filling every section from your Records and what you remember (write "none" where a section is empty). Overwrite it during THIS turn even if you updated it a moment ago, so it includes everything that happened since.

${BRIEF_TEMPLATE}

After you reply, the hub starts you fresh: your Records (this brief included) and the most recent turns are loaded for you, and recall finds everything older. Reply "brief written" plus one line on anything you left to recall.`;
}

const MIN_BRIEF_BYTES = 400;
const AGENT_REQUEST_GRACE_MS = 120 * 1000;   // a brief written this long before the agent's own request still counts
const RUN_TOLERANCE_MS = 5000;
const RESUME_PROMPT = `[Resumed after compression, from the hub] Your previous session was closed after you wrote your working brief. Your Records (the brief included) and your most recent turns are in front of you; recall finds anything older. In four to six short lines, tell the owner what you are in the middle of and what you will do next. Ask nothing, use no tools, then wait for them.`;

/** A compression prompt the hub would not start because the agent stayed busy (the turn was never asked). */
class BusyError extends Error { constructor(message) { super(message); this.busy = true; } }

function createCompaction({ now = Date.now, log = console.log, post, resetSession, getAgent, getSetting = () => undefined, onEvent = null,
  getRecentRows = null, chunkCharsFor = null, briefStatus = null, resumeAfterReset = true, file = STATE_FILE, persist = true,
  // isBusy(agent) -> true while a turn of that agent runs (lib/sdk-chat isAgentActive); sleep(ms) for the waits (tests pass a fake)
  isBusy = () => false, sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }),
  busyWaitMs = BUSY_WAIT_MS, busyRetries = BUSY_RETRIES, busyPollMs = BUSY_POLL_MS } = {}) {
  const state = new Map();   // agent -> { tokens, limit, pct, sessionId, lastRunAt, lastRunSession, compactedAt, running, requested, ... }

  // Durable bits survive a restart: when an agent was last compressed (the gateway recent window starts there).
  if (persist) { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); for (const [k, v] of Object.entries(j || {})) state.set(k, { ...v, running: false, waitingTurn: false, requested: null, requestedAt: null, requestedSessionId: null, lastReadingSessionId: null }); } catch {} }
  let saveTimer = null;
  // Written whole to a temporary file and renamed into place, so a failed write never leaves half a file. strict: the
  // error is thrown (a rename must know its state was kept); otherwise it is best effort, as for readings.
  function writeState({ strict = false } = {}) {
    if (!persist) return;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }   // this write carries the readings waiting for it
    try {
      const out = {};
      for (const [k, v] of state) out[k] = { lastRunAt: v.lastRunAt || null, lastRunSession: v.lastRunSession || null, compactedAt: v.compactedAt || null, lastReason: v.lastReason || null, lastMode: v.lastMode || null, lastReset: !!v.lastReset, lastBusy: !!v.lastBusy, overtakenBriefMs: Number.isFinite(v.overtakenBriefMs) ? v.overtakenBriefMs : null, lastOk: v.lastOk !== false, lastError: v.lastError || null,
        readings: Array.isArray(v.readings) ? v.readings.slice(-HISTORY) : [], runs: Array.isArray(v.runs) ? v.runs.slice(-HISTORY) : [] };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let mode = 0o644; try { mode = fs.statSync(file).mode & 0o777; } catch {}   // the file keeps its permissions
      const tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode }); fs.chmodSync(tmp, mode); fs.renameSync(tmp, file); }
      catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
    } catch (e) { if (strict) throw e; }
  }
  function save() { writeState(); }

  // Readings come at the end of every turn: they are written with the next save, or within SAVE_DELAY_MS, or by flush()
  // (the hub's shutdown).
  function saveSoon() {
    if (!persist || saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; save(); }, SAVE_DELAY_MS);
    if (saveTimer.unref) saveTimer.unref();
  }

  function emit(type, data) { if (onEvent) { try { onEvent({ type, ...data }); } catch {} } }

  function settingsFor(agentName) {
    let rec = null; try { rec = getAgent ? getAgent(agentName) : null; } catch {}
    const local = !!(rec && LOCAL_RE.test(String(rec.model || '')));
    const c = (rec && rec.compaction) || {};
    const settingMode = getSetting('compactionMode');
    const mode = MODES.includes(c.mode) ? c.mode : MODES.includes(settingMode) ? settingMode : (local ? LOCAL_MODE : DEFAULT_MODE);
    let at = Number(c.at); if (!(at > 0 && at < 1)) { at = Number(getSetting('compactionAt')); if (!(at > 0 && at < 1)) at = local ? LOCAL_AT : DEFAULT_AT; }
    return { mode, at, local, model: rec ? rec.model || null : null };
  }

  function get(agentName) {
    const s = state.get(agentName) || { tokens: 0, limit: 0, pct: 0, sessionId: null, lastRunAt: null, lastRunSession: null, compactedAt: null, running: false, requested: null, requestedAt: null, requestedSessionId: null, lastReadingSessionId: null };
    return { agent: agentName, ...s, ...settingsFor(agentName), briefFile: BRIEF_FILE };
  }
  /** When this agent was last compressed (ISO) or null: the gateway recent window starts here. */
  function compactedAt(agentName) { const s = state.get(agentName); return s && s.compactedAt ? s.compactedAt : null; }

  /** Called at the end of every provider turn with the context size the provider reported or the hub estimated. */
  function noteUsage(agentName, tokens, limit, sessionId = null) {
    const s = state.get(agentName) || {};
    const t = Number(tokens) || 0; const l = Number(limit) || 0;
    const pct = l ? Math.round((t / l) * 100) : 0;
    const readings = t > 0 && l > 0 ? [...(Array.isArray(s.readings) ? s.readings : []), { at: new Date(now()).toISOString(), tokens: t, limit: l }].slice(-HISTORY) : s.readings;
    state.set(agentName, { ...s, tokens: t, limit: l, pct, sessionId: sessionId || s.sessionId || null, readings,
      // Ephemeral and authoritative: exactly what this reading supplied (null when none), never the previous id. Not persisted.
      lastReadingSessionId: typeof sessionId === 'string' && sessionId ? sessionId : null });
    if (readings !== s.readings) saveSoon();
    const { mode, at } = settingsFor(agentName);
    const due = mode !== 'off' && l > 0 && t >= at * l;
    const requested = !!s.requested;
    if (!due && !requested) return null;
    return maybeRun(agentName, requested ? s.requested : 'threshold');
  }

  /** The agent asked (compress_context tool) or the owner pressed the button: run after the current turn. */
  function request(agentName, reason = 'agent') {
    const s = state.get(agentName) || {};
    // The first request keeps its time: a request queued behind a running turn is judged from when it was made.
    const keep = s.requested === reason && Number.isFinite(s.requestedAt);
    // The id of the latest reading is captured in the same write as the time (null if that reading had none); a duplicate keeps the original binding.
    const sid = keep ? (s.requestedSessionId || null) : (typeof s.lastReadingSessionId === 'string' && s.lastReadingSessionId ? s.lastReadingSessionId : null);
    state.set(agentName, { ...s, requested: reason, requestedAt: keep ? s.requestedAt : now(), requestedSessionId: sid });
    const { mode } = settingsFor(agentName);
    if (mode === 'off') return `Context compression is OFF for you (the owner can switch it to dry run, on or assisted in your settings). Nothing will happen.`;
    if (mode === 'dry') return `Noted. Your compression turn runs as soon as this turn ends (dry run: your session stays as it is; the owner reads your brief first).`;
    return `Noted. Your compression runs as soon as this turn ends${mode === 'assisted' ? ' (in slices sized to your window)' : ''}, and then you resume fresh, seeded with your Records and the recent turns.`;
  }

  function maybeRun(agentName, reason) {
    const s = state.get(agentName) || {};
    if (s.running) return null;
    const { mode } = settingsFor(agentName);
    if (mode === 'off') { state.set(agentName, { ...s, requested: null, requestedAt: null, requestedSessionId: null }); return null; }
    if (reason === 'threshold') {
      if (s.lastRunSession && s.sessionId && s.lastRunSession === s.sessionId && mode === 'dry') return null;   // dry run already written for this session
      if (s.lastRunAt && now() - s.lastRunAt < MIN_GAP_MS) return null;
    }
    return run(agentName, reason);
  }

  /** Waits while the agent is busy, at most busyWaitMs from this call. -> true when it is free. Emits compaction_waiting once per run. */
  async function waitFree(agentName, waiting) {
    const deadline = now() + busyWaitMs;
    let busy = false; try { busy = !!isBusy(agentName); } catch { busy = false; }
    // While the run waits behind another turn, that turn keeps everything it is sent (isRunning is false): the agent is not
    // compressing yet. The moment it is free the flag clears (no await in between) and compaction_active is told.
    if (busy) setWaitingTurn(agentName, true);
    while (busy) {
      tellWaiting(agentName, waiting);
      if (now() >= deadline) return false;   // the run gives up; running is cleared at its end
      await sleep(Math.max(1, Math.min(busyPollMs, deadline - now())));
      try { busy = !!isBusy(agentName); } catch { busy = false; }
    }
    if (setWaitingTurn(agentName, false)) emit('compaction_active', { agent: agentName });
    return true;
  }
  /** Sets the "waiting behind another turn" mark of a running compression; -> true when it changed. */
  function setWaitingTurn(agentName, on) {
    const cur = state.get(agentName) || {};
    if (!!cur.waitingTurn === on) return false;
    state.set(agentName, { ...cur, waitingTurn: on });
    return true;
  }
  function tellWaiting(agentName, waiting) {
    if (waiting.told) return;
    waiting.told = true; log(`[compaction] ${agentName}: busy with another turn; the compression turn waits for it to end`); emit('compaction_waiting', { agent: agentName });
  }
  /** Posts one compression prompt once the agent is free; a busy refusal (the hub's 409) waits and asks again, at most busyRetries
   *  times. Throws BusyError when the turn could not be started; any other error as it came. */
  async function postWhenFree(agentName, message, waiting, beforePost = null) {
    for (let refusals = 0; ; ) {
      if (!(await waitFree(agentName, waiting))) throw new BusyError(`memory tidying could not start: the agent stayed busy with other turns for ${Math.round(busyWaitMs / 60000)} minutes; it will try again after a later turn`);
      if (beforePost) await beforePost();   // right before each attempt (a refused one is taken again)
      try { return await post(agentName, message); }
      catch (e) {
        if (!(e && e.busy)) throw e;
        refusals++;
        tellWaiting(agentName, waiting);
        if (refusals > busyRetries) throw new BusyError(`memory tidying could not start: the hub refused it ${refusals} times (${String(e.message || 'busy').slice(0, 160)}); it will try again after a later turn`);
        await sleep(busyPollMs);
      }
    }
  }

  /** run(agent, reason) -> Promise<{ ok, mode, reset, reply, parts }>. Runs the agent's compression turn(s); resets only in modes on / assisted. */
  async function run(agentName, reason = 'owner') {
    const started = { v: false };
    try { return await runBody(agentName, reason, started); }
    catch (e) {
      // Whatever threw between compaction_start and compaction_end: the run is over, the flag is cleared and the end is announced.
      if (!started.v) throw e;
      const error = (e && e.message) || 'unknown error';
      log(`[compaction] ${agentName}: the run failed unexpectedly: ${error}`);
      try { state.set(agentName, { ...(state.get(agentName) || {}), running: false, waitingTurn: false, lastOk: false, lastError: error }); save(); } catch { try { const cur = state.get(agentName); if (cur) { cur.running = false; cur.waitingTurn = false; } } catch {} }
      emit('compaction_end', { agent: agentName, ok: false, reset: false, error, parts: 0 });
      return { ok: false, error, parts: 0 };
    }
  }
  async function runBody(agentName, reason, started) {
    const s = state.get(agentName) || {};
    if (s.running) return { ok: false, error: 'already running' };
    const { mode } = settingsFor(agentName);
    if (mode === 'off' && reason !== 'owner') return { ok: false, error: 'memory tidying is off for this agent' };
    const effMode = mode === 'off' ? 'dry' : mode;   // an owner's manual press on an 'off' agent is a dry run
    // Only a real request by the agent widens the window; the time is consumed here so it is never reused.
    // The 120 s grace also needs the request's recorded session id to equal the latest reading's id (lastReadingSessionId); a changed or missing id means the strict window.
    const requestAt = reason === 'agent' && s.requested === 'agent' && Number.isFinite(s.requestedAt)
      && typeof s.requestedSessionId === 'string' && s.requestedSessionId !== '' && s.requestedSessionId === s.lastReadingSessionId
      // After a run another turn overtook, only a brief written during this run counts (that turn may have changed the brief or the facts).
      && !Number.isFinite(s.overtakenBriefMs) ? s.requestedAt : null;
    // waitingTurn: the run waits behind a turn that is running now (isRunning stays false until waitFree sees the agent free)
    let busyNow = false; try { busyNow = !!isBusy(agentName); } catch { busyNow = false; }
    state.set(agentName, { ...s, running: true, waitingTurn: busyNow, requested: null, requestedAt: null, requestedSessionId: null });
    started.v = true;
    const runStartedAt = now();
    log(`[compaction] ${agentName}: compression (${effMode}, ${reason}, context ${s.pct || 0}%)`);
    emit('compaction_start', { agent: agentName, mode: effMode, reason, pct: s.pct || 0, ...(Number.isFinite(runStartedAt) ? { startedAt: new Date(runStartedAt).toISOString() } : {}) });   // the hub's clock: a page compares it only with the hub's saved times
    let reply = ''; let ok = true; let error = null; let parts = 0; let busy = false;
    const waiting = { told: false };
    // After a run another turn overtook: the brief's time right before the brief-writing prompt is sent; only a brief written after it counts
    // (the intervening turn may have rewritten the brief, and decided things after that, before this run asked).
    let briefBefore = null;
    const snapBrief = Number.isFinite(s.overtakenBriefMs) && briefStatus ? async () => {
      try { const b = await briefStatus(agentName); briefBefore = b && b.exists && Number.isFinite(b.mtimeMs) ? b.mtimeMs : 0; } catch { briefBefore = Infinity; }
    } : null;
    try {
      if (effMode === 'assisted') {
        // Slices sized to the model's window; the agent extracts from each, then writes the brief from its Records.
        const rows = getRecentRows ? await getRecentRows(agentName, { since: s.compactedAt || null }) : [];
        const chunkChars = Math.max(2000, chunkCharsFor ? await chunkCharsFor(agentName) : 12000);
        const chunks = require('./context-budget').chunkRows(rows, chunkChars, require('./timezone').zoneForAgent(agentName));
        parts = chunks.length;
        for (let i = 0; i < chunks.length; i++) {
          emit('compaction_progress', { agent: agentName, part: i + 1, parts: chunks.length });
          await postWhenFree(agentName, assistedPartPrompt({ i: i + 1, n: chunks.length, chunk: chunks[i] }), waiting);
        }
        reply = String(await postWhenFree(agentName, assistedFinalPrompt({ reason, pct: s.pct || 0 }), waiting, snapBrief) || '');
      } else {
        reply = String(await postWhenFree(agentName, compressionPrompt({ agent: agentName, pct: s.pct || 0, mode: effMode, reason }), waiting, snapBrief) || '');
      }
    } catch (e) {
      ok = false; busy = !!(e && e.busy);
      // A refusal that is not "busy" (hub halted, paused after a restore): the turn never started either; say so in the hub's words.
      error = busy ? e.message : (e && e.status ? `memory tidying could not start: ${e.message}` : (e && e.message) || 'unknown error');
      log(`[compaction] ${agentName}: ${error}`);
    }
    let reset = false; let resumed = null; let overtakenBriefMs = null;
    if (ok && (effMode === 'on' || effMode === 'assisted')) {
      // Safety: require a brief written during this run, or shortly before the agent's own request.
      let brief = null; try { brief = briefStatus ? await briefStatus(agentName) : null; } catch {}
      // It must also be newer than the last reset, so a brief from a previous session is never accepted.
      const compactedMs = s.compactedAt ? Date.parse(s.compactedAt) : NaN;
      const acceptable = !!(brief && brief.exists && brief.bytes >= MIN_BRIEF_BYTES && Number.isFinite(brief.mtimeMs)
        && (requestAt !== null ? brief.mtimeMs >= requestAt - AGENT_REQUEST_GRACE_MS : brief.mtimeMs >= runStartedAt - RUN_TOLERANCE_MS)
        && !(Number.isFinite(compactedMs) && brief.mtimeMs <= compactedMs)
        // A brief that another turn overtook before the reset (a postponed run) is never used: only a strictly newer one.
        && !(Number.isFinite(s.overtakenBriefMs) && brief.mtimeMs <= s.overtakenBriefMs)
        && !(snapBrief && !(briefBefore !== null && brief.mtimeMs > briefBefore)));
      if (briefStatus && !acceptable) {
        ok = false; error = `the agent didn't write its notes while tidying its memory (${brief && brief.exists && Number.isFinite(brief.mtimeMs) ? `${brief.bytes} bytes, last changed ${new Date(brief.mtimeMs).toISOString()}` : 'no notes found'}); the session was kept. It will try again at the next threshold or when the agent asks`;
        log(`[compaction] ${agentName}: ${error}`);
      } else if ((() => { try { return !!isBusy(agentName); } catch { return false; } })()) {
        // Another turn started after the compression turn: the brief misses that turn's work, and a reset during it would be undone when it
        // saves its session. The session is kept and the run postponed (no gap): the next turn's end asks for a fresh brief.
        ok = false; busy = true; overtakenBriefMs = brief && Number.isFinite(brief.mtimeMs) ? brief.mtimeMs : now();
        error = 'another turn started after the brief was written, so the session was kept; a fresh brief is asked for after that turn';
        log(`[compaction] ${agentName}: ${error}`);
      } else {
        try {
          await resetSession(agentName); reset = true;
          // Recorded at once, before the resume turn: the gateway's recent window starts here, and a turn finished after the reset must fall after it.
          const at = new Date(now()).toISOString();
          state.set(agentName, { ...(state.get(agentName) || {}), tokens: 0, pct: 0, sessionId: null, lastReadingSessionId: null, compactedAt: at, overtakenBriefMs: null });
          save();
          log(`[compaction] ${agentName}: session reset; next turn starts fresh from Records + archive`);
        } catch (e) { ok = false; error = `reset failed: ${e.message}`; }
      }
      // The first words after a rollover go into the chat, so the owner can see at once whether the agent came back coherent. Only when the
      // agent is free now: a turn the person already started opens the fresh session itself.
      if (reset && resumeAfterReset) {
        let free = true; try { free = !isBusy(agentName); } catch { free = true; }
        if (!free) log(`[compaction] ${agentName}: resume turn skipped: another turn already started the fresh session`);
        else {
          try { resumed = String(await post(agentName, RESUME_PROMPT) || '').slice(0, 2000); emit('compaction_resumed', { agent: agentName, reply: resumed.slice(0, 600) }); }
          catch (e) { log(`[compaction] ${agentName}: resume turn ${e && e.busy ? 'skipped: another turn already started the fresh session' : `failed: ${e.message}`}`); }
        }
      }
    }
    const after = state.get(agentName) || {};
    const ts = new Date(now()).toISOString();
    const runs = [...(Array.isArray(after.runs) ? after.runs : []), { at: ts, ok, mode: effMode, reason, reset, ...(busy ? { busy: true } : {}), ...(error ? { error: String(error).slice(0, 300) } : {}) }].slice(-HISTORY);
    // Postponed (busy): the MIN_GAP_MS clock and the dry-run session mark stay as they were, and a request by the agent or the owner is kept
    // (with its original time and session) so the next turn's end runs it again. A threshold run comes back by itself at the next reading.
    const keepReq = busy && reason !== 'threshold' && !after.requested;
    // A request made while this run waited or worked (the agent's compress_context during the busy turn) is answered by a run that succeeded.
    const answered = ok && after.requested && Number.isFinite(after.requestedAt) && after.requestedAt >= runStartedAt;
    state.set(agentName, { ...after, running: false, waitingTurn: false, lastReason: reason, lastMode: effMode, lastReset: reset, lastOk: ok, lastError: error, lastParts: parts, lastBusy: busy, runs,
      ...(busy ? {} : { lastRunAt: now(), lastRunSession: reset ? null : (after.sessionId || s.sessionId || null) }),
      ...(keepReq ? { requested: reason, requestedAt: s.requested === reason && Number.isFinite(s.requestedAt) ? s.requestedAt : now(), requestedSessionId: s.requested === reason ? (s.requestedSessionId || null) : null } : {}),
      ...(answered ? { requested: null, requestedAt: null, requestedSessionId: null } : {}),
      ...(overtakenBriefMs !== null ? { overtakenBriefMs } : {}) });
    save();
    emit('compaction_end', { agent: agentName, mode: effMode, reason, ok, reset, error, parts, ...(busy ? { busy: true } : {}) });
    return { ok, mode: effMode, reset, reply, error, parts, resumed, ...(busy ? { busy: true } : {}) };
  }

  /** True between compaction_start and compaction_end (a restart clears it), except while the run still waits behind another turn. */
  function isRunning(agentName) { const s = state.get(agentName); return !!s && s.running === true && s.waitingTurn !== true; }

  /** Write anything waiting now (the hub calls this when it shuts down). */
  function flush() { if (saveTimer) save(); }

  /** The agent's recent context readings ({ at, tokens, limit }, oldest first) and compression runs ({ at, ok, mode,
   *  reason, reset, error }), each the last HISTORY, for lib/memory-health. */
  function history(agentName) {
    const s = state.get(agentName) || {};
    return { readings: Array.isArray(s.readings) ? s.readings.slice() : [], runs: Array.isArray(s.runs) ? s.runs.slice() : [] };
  }

  /** rename(from, to): a renamed agent keeps its compression state and history (lib/agents renameAgent). */
  function rename(from, to) {
    if (!state.has(from)) return false;
    const had = state.get(to);
    state.set(to, state.get(from)); state.delete(from);
    try { writeState({ strict: true }); }
    catch (e) { state.set(from, state.get(to)); if (had === undefined) state.delete(to); else state.set(to, had); throw e; }
    return true;
  }

  return { get, isRunning, noteUsage, request, run, settingsFor, compactedAt, history, flush, rename, compressionPrompt, assistedPartPrompt, assistedFinalPrompt, BRIEF_FILE, BRIEF_TEMPLATE, DEFAULT_AT, DEFAULT_MODE, MODES };
}

let shared = null;
function getCompaction(opts) { if (!shared) shared = createCompaction(opts); return shared; }

module.exports = { BUSY_WAIT_MS, BUSY_RETRIES, BUSY_POLL_MS, createCompaction, getCompaction, compressionPrompt, assistedPartPrompt, assistedFinalPrompt, BRIEF_FILE, BRIEF_TEMPLATE, DEFAULT_AT, DEFAULT_MODE, LOCAL_AT, LOCAL_MODE, MIN_GAP_MS, MODES, MIN_BRIEF_BYTES, RESUME_PROMPT, HISTORY };
