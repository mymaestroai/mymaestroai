'use strict';
/**
 * local-card-queue.js — who may use the graphics card next.
 *
 * llama-swap never cuts a running answer: a request for another model waits until the running ones are done. But it is not
 * fair: while requests for model A keep overlapping, a request for B waits for ever. This queue sits in front of the gateway's
 * local requests and keeps an order:
 *   - arrival order: a request starts when no running request conflicts with it and no EARLIER waiter conflicts with it;
 *   - exception: a request for a model that is already running may join while the oldest conflicting waiter has waited less
 *     than joinGraceMs (a short burst does not swap models back and forth);
 *   - when a request ends the waiters are looked at again in order; all waiters of one model that may run start together;
 *   - models that do not conflict (another card) never wait for each other;
 *   - nobody is refused: after maxWaitMs a waiter goes on anyway (llama-swap still protects the running answer), and a running
 *     request older than maxHoldMs no longer blocks others (a stream nobody reads).
 * It never changes the model or provider of a request. Timers are unref'ed: none keeps the process alive.
 */

function abortError(signal) {
  const r = signal && signal.reason;
  if (r instanceof Error) return r;
  try { return new DOMException('This operation was aborted', 'AbortError'); }
  catch { const e = new Error('This operation was aborted'); e.name = 'AbortError'; return e; }
}

function createCardQueue(opts = {}) {
  const conflicts = typeof opts.conflicts === 'function' ? opts.conflicts : (a, b) => a !== b;
  const same = typeof opts.same === 'function' ? opts.same : (a, b) => a === b;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
  const maxWaitMs = opts.maxWaitMs !== undefined ? opts.maxWaitMs : 10 * 60 * 1000;
  const joinGraceMs = opts.joinGraceMs !== undefined ? opts.joinGraceMs : 15 * 1000;
  const maxHoldMs = opts.maxHoldMs !== undefined ? opts.maxHoldMs : 10 * 60 * 1000;

  const running = new Set();   // { model, at, timer }
  let waiters = [];            // { model, at, resolve, reject, timer, signal, onAbort, onWait, waitCalled }

  const unref = (t) => { try { if (t && typeof t.unref === 'function') t.unref(); } catch { /* ignore */ } return t; };
  const clash = (a, b) => { try { return !!conflicts(a, b); } catch { return a !== b; } };
  const alike = (a, b) => { try { return !!same(a, b); } catch { return a === b; } };
  const stale = (r, t) => t - r.at >= maxHoldMs;

  function blockerFor(w, idx, t) {
    for (const r of running) if (!stale(r, t) && clash(w.model, r.model)) return { by: r, running: true };
    for (let i = 0; i < idx; i++) if (clash(w.model, waiters[i].model)) return { by: waiters[i], running: false };
    return null;
  }
  function canStart(w, idx, t) {
    for (const r of running) if (!stale(r, t) && clash(w.model, r.model)) return false;
    let oldest = null;
    for (let i = 0; i < idx; i++) if (clash(w.model, waiters[i].model) && (!oldest || waiters[i].at < oldest.at)) oldest = waiters[i];
    if (!oldest) return true;
    // join: the model is already running and the oldest conflicting waiter has not waited long
    let alreadyRunning = false;
    for (const r of running) if (!stale(r, t) && alike(w.model, r.model)) { alreadyRunning = true; break; }
    return alreadyRunning && t - oldest.at < joinGraceMs;
  }

  function detach(w) {
    if (w.timer) { clearTimer(w.timer); w.timer = null; }
    if (w.signal && w.onAbort) { try { w.signal.removeEventListener('abort', w.onAbort); } catch { /* ignore */ } }
  }

  function start(w) {
    detach(w);
    const entry = { model: w.model, at: now(), timer: null, released: false };
    running.add(entry);
    // a request held longer than maxHoldMs stops blocking: look at the waiters again then
    entry.timer = unref(setTimer(() => { entry.timer = null; pump(); }, maxHoldMs));
    const release = () => {
      if (entry.released) return;
      entry.released = true;
      if (entry.timer) { clearTimer(entry.timer); entry.timer = null; }
      running.delete(entry);
      pump();
    };
    w.started = true;
    w.resolve(release);
  }

  function pump() {
    const t = now();
    for (let i = 0; i < waiters.length;) {
      const w = waiters[i];
      if (canStart(w, i, t)) { waiters.splice(i, 1); start(w); } else i++;
    }
  }

  function acquire(model, { signal, onWait } = {}) {
    if (signal && signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const w = { model, at: now(), resolve, reject, timer: null, signal, onAbort: null, started: false };
      waiters.push(w);
      pump();
      if (w.started) return;
      // it has to wait
      const blocker = blockerFor(w, waiters.indexOf(w), now());
      if (typeof onWait === 'function') { try { onWait(blocker ? blocker.by.model : undefined); } catch { /* ignored */ } }
      w.timer = unref(setTimer(() => {   // never refused: after maxWaitMs it goes on anyway
        w.timer = null;
        const i = waiters.indexOf(w);
        if (i < 0) return;
        waiters.splice(i, 1);
        start(w);
        pump();
      }, maxWaitMs));
      if (signal) {
        w.onAbort = () => {
          const i = waiters.indexOf(w);
          if (i < 0) return;
          waiters.splice(i, 1);
          detach(w);
          reject(abortError(signal));
          pump();   // the ones behind it move up
        };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
    });
  }

  function state() {
    const t = now();
    return {
      running: [...running].map(r => ({ model: r.model, heldMs: t - r.at, stale: stale(r, t) })),
      waiting: waiters.map(w => ({ model: w.model, waitedMs: t - w.at })),
    };
  }

  function reset() {
    for (const r of running) if (r.timer) clearTimer(r.timer);
    running.clear();
    const gone = waiters; waiters = [];
    for (const w of gone) { detach(w); w.reject(new Error('The graphics card queue was reset')); }
  }

  return { acquire, state, reset };
}

// ── the gateway's shared queue ───────────────────────────────────────────

function localModels() { return require('./local-models').getLocalModels(); }
// the resolved entry id of a model name or alias (an unknown name stays as it is)
function entryId(name) {
  const bare = String(name == null ? '' : name).replace(/^local\//, '');
  try {
    const lm = localModels();
    const e = lm.models.get(bare) || lm.models.list().find(x => (x.aliases || []).includes(bare));
    return e ? e.id : bare;
  } catch { return bare; }
}
function sameEntry(a, b) { return entryId(a) === entryId(b); }
function conflicts(a, b) {
  if (sameEntry(a, b)) return false;
  try { return localModels().sharesCard(a, b) !== false; } catch { return true; }
}

const shared = createCardQueue({ conflicts, same: sameEntry });

module.exports = { createCardQueue, shared, conflicts, sameEntry, entryId, abortError };
