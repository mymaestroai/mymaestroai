'use strict';
/**
 * The leaked-key detector's timer: if ETH leaves a trading wallet and the hub sent nothing, the
 * wallet service says so loudly. The check runs every minute once the install has a wallet; an
 * install without one has no timer at all. A running timer never stops itself.
 *
 *   createOutflowWatch({ service, setTimer, clearTimer, everyMs }) -> { ensure(), stop(), running() }
 *     service   the wallet service, or a function returning it (looked up on first use)
 *     ensure()  start the timer when there is a wallet and none runs; returns true when one runs.
 *               Idempotent, never throws. A keystore that exists but cannot be read counts as
 *               "has a wallet": a missed alert is worse than an extra timer.
 *               It also sets keystore.onWalletAdded, so a wallet created or imported later starts it.
 */
function createOutflowWatch({ service, setTimer = setInterval, clearTimer = clearInterval, everyMs = 60 * 1000 } = {}) {
  let timer = null;

  const svc = () => (typeof service === 'function' ? service() : service);

  /** true / false, or 'unreadable' when the keystore is there but cannot be read. */
  function hasWallet(ks) {
    try {
      if (!ks.exists()) return false;
      return ks.list().length > 0;
    } catch { return true; }
  }

  function stop() {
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

  function ensure() {
    try {
      const s = svc();
      const ks = s && s.keystore;
      if (!ks) return timer !== null;
      if (ks.onWalletAdded !== hook) ks.onWalletAdded = hook;
      if (timer !== null) return true;
      if (!hasWallet(ks)) return false;
      timer = setTimer(tick, everyMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return true;
    } catch { return timer !== null; }
  }
  const hook = () => { ensure(); };

  return { ensure, stop, running: () => timer !== null };
}

module.exports = { createOutflowWatch };
