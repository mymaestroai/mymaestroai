'use strict';
const fs = require('fs');
const path = require('path');

/**
 * The leaked-key detector's timer: if ETH leaves a trading wallet and the hub sent nothing, the
 * wallet service says so loudly. The check runs every minute once the install has a wallet; an
 * install without one has no timer at all. A running timer never stops itself.
 *
 *   createOutflowWatch({ service, setTimer, clearTimer, everyMs, setRetry, clearRetry,
 *                        retryFirstMs, retryMaxMs, watchDir }) -> { ensure(), stop(), running() }
 *     service   the wallet service, or a function returning it (looked up on each ensure())
 *     ensure()  start the timer when there is a wallet and none runs; returns true when one runs.
 *               Idempotent, never throws. A keystore that exists but cannot be read counts as
 *               "has a wallet": a missed alert is worse than an extra timer.
 *               It also sets keystore.onWalletAdded, so a wallet created or imported later starts it.
 *
 * Coverage never silently ends:
 *   - If the install cannot be classified (the service or its keystore cannot be obtained, or the
 *     hook cannot be attached), ONE unref'd retry is scheduled: retryFirstMs (30 s), doubling, capped
 *     at retryMaxMs (15 min) and continuing at the cap until it can classify. A retry just calls ensure().
 *   - If there is no wallet, the keystore's folder is watched (watchDir, default fs.watch, at most one
 *     watcher); an event for the keystore's file name (or without a name) calls ensure(), so a keystore
 *     copied into place while running starts the timer. The watch is closed as soon as the timer runs.
 *     A watcher error, or a watchDir that throws, closes it and falls back to the retry schedule, whose
 *     retry calls ensure() again (which tries the watch again). A keystore without a file path cannot
 *     be watched; it is rechecked on the retry schedule.
 *   - stop() clears the timer, the retry and the watcher.
 */
function createOutflowWatch({
  service, setTimer = setInterval, clearTimer = clearInterval, everyMs = 60 * 1000,
  setRetry = setTimeout, clearRetry = clearTimeout, retryFirstMs = 30000, retryMaxMs = 900000,
  watchDir = (dir, cb) => fs.watch(dir, { persistent: false }, cb),
} = {}) {
  let timer = null;
  let retry = null;
  let retryDelay = retryFirstMs;
  let watcher = null;
  let busy = false;   // ensure -> watch -> ensure must never recurse

  const svc = () => (typeof service === 'function' ? service() : service);

  /** true / false; a keystore that is there but cannot be read counts as true. */
  function hasWallet(ks) {
    try {
      if (!ks.exists()) return false;
      return ks.list().length > 0;
    } catch { return true; }
  }

  function closeWatcher() {
    if (!watcher) return;
    const w = watcher; watcher = null;
    try { w.close(); } catch { /* already closed */ }
  }

  function cancelRetry() {
    if (retry === null) return;
    const r = retry; retry = null;
    try { clearRetry(r); } catch { /* already gone */ }
  }

  function scheduleRetry() {
    if (retry !== null) return;   // one pending retry, never stacked
    try {
      const h = setRetry(() => { retry = null; ensure(); }, retryDelay);
      if (h && typeof h.unref === 'function') h.unref();
      retry = h === undefined || h === null ? true : h;
      retryDelay = Math.min(retryDelay * 2, retryMaxMs);
    } catch { /* cannot schedule now: the next ensure() (route or hook) tries again */ }
  }

  function stop() {
    cancelRetry();
    closeWatcher();
    retryDelay = retryFirstMs;
    if (timer === null) return;
    const t = timer; timer = null;
    try { clearTimer(t); } catch { /* already gone */ }
  }

  function tick() {
    try {
      const s = svc();
      let n;
      try { n = s.keystore.list().length; } catch { return; }   // unreadable now: keep the timer, check next time
      if (!n) return;   // the file may just be being replaced: the timer stays, a missed alert is worse than an idle minute
      Promise.resolve(s.checkOutflows('base')).catch(() => {});
    } catch { /* wallet feature unused */ }
  }

  function startTimer() {
    timer = setTimer(tick, everyMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    closeWatcher(); cancelRetry(); retryDelay = retryFirstMs;
  }

  /** Open the folder watch when none is open. Returns true when a watch is open. */
  function openWatch(ks) {
    if (watcher) return true;
    try {
      if (!ks.file || typeof ks.file !== 'string') return false;
      const base = path.basename(ks.file);
      let w;
      const onEvent = (evt, filename) => {
        if (filename != null && String(filename) !== base) return;   // cheap: nothing else is read
        ensure();
      };
      w = watchDir(path.dirname(ks.file), onEvent);
      if (!w) return false;
      watcher = w;
      if (typeof w.on === 'function') {
        w.on('error', () => {
          if (watcher !== w) return;
          closeWatcher();
          scheduleRetry();
        });
      }
      return true;
    } catch { closeWatcher(); return false; }
  }

  function ensure() {
    if (busy) return timer !== null;
    busy = true;
    try {
      const s = svc();
      const ks = s && s.keystore;
      if (!ks) { if (timer === null) scheduleRetry(); return timer !== null; }
      if (ks.onWalletAdded !== hook) ks.onWalletAdded = hook;
      if (timer !== null) return true;
      if (hasWallet(ks)) { startTimer(); return true; }
      // Truly no wallet: watch the folder so a keystore put in place later is noticed.
      if (!openWatch(ks)) { scheduleRetry(); return false; }
      cancelRetry(); retryDelay = retryFirstMs;
      if (hasWallet(ks)) { startTimer(); return true; }   // it appeared between the first check and the watch
      return false;
    } catch {
      if (timer === null) { closeWatcher(); scheduleRetry(); }
      return timer !== null;
    } finally { busy = false; }
  }
  const hook = () => { ensure(); };

  return { ensure, stop, running: () => timer !== null };
}

module.exports = { createOutflowWatch };
