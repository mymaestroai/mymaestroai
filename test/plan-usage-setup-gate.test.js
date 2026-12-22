'use strict';
// With no Claude sign-in the plan-usage reader starts no Claude client: no fetch, no log line per tick. The cheap stamp
// watch stays on, so a later sign-in starts the reading by itself.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('plan-usage-setup-gate-iso-');
const { createPlanUsage, POLL_MS } = require(path.join(ISO.lib, 'plan-usage'));

function clock() {
  let t = Date.parse('2026-10-12T12:00:00Z'); let id = 0; const timers = new Map();
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
  return {
    now: () => t, setTimer: (fn, ms) => { const k = ++id; timers.set(k, { at: t + ms, fn }); return k; }, clearTimer: (k) => { timers.delete(k); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); t = due[1].at; due[1].fn(); await settle();
      }
      t = end; await settle();
    },
  };
}
function rig({ stamp, requireSignIn = true }) {
  const c = clock(); const logs = []; let calls = 0;
  const pu = createPlanUsage({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, requireSignIn,
    fetchUsage: async () => { calls++; return { subscription_type: 'max', rate_limits_available: true, rate_limits: { seven_day: { utilization: 10, resets_at: '2026-10-14T23:00:00Z' } } }; },
    log: (m) => logs.push(m), listAgents: () => [], notify: () => {}, credentialStamp: () => stamp.v });
  return { pu, c, logs, calls: () => calls };
}

test('no sign-in: fetchUsage is never called over several poll periods, one plain line at start, none per tick', async () => {
  const r = rig({ stamp: { v: null } });
  r.pu.start();
  await r.c.advance(5000 + POLL_MS * 4);
  assert.strictEqual(r.calls(), 0);
  await r.pu.refresh();
  assert.strictEqual(r.calls(), 0);
  assert.deepStrictEqual(r.logs, ['[plan-usage] off (no Claude sign-in)']);
  r.pu.stop();
});

test('a sign-in that appears later starts the reading soon after (watch + 5 s wait)', async () => {
  const stamp = { v: null };
  const r = rig({ stamp });
  r.pu.start();
  await r.c.advance(POLL_MS * 2);
  assert.strictEqual(r.calls(), 0);
  stamp.v = 'a';
  await r.c.advance(15000 + 5000 + 100);
  assert.ok(r.calls() >= 1);   // (a scheduled poll may fall in the same window as the sign-in wait)
  r.pu.stop();
});

test('sign-in from the start: the first read at 5 s, then every POLL_MS, no off line', async () => {
  const r = rig({ stamp: { v: 'a' } });
  r.pu.start();
  await r.c.advance(5000);
  assert.strictEqual(r.calls(), 1);
  await r.c.advance(POLL_MS);
  assert.strictEqual(r.calls(), 2);
  assert.ok(!r.logs.some(l => /off \(no Claude sign-in\)/.test(l)));
  r.pu.stop();
});
