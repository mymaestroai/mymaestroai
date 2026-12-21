'use strict';

/**
 * scheduler-meeting-alerts.test.js
 *
 * Covers the log-spam fix for the 1-minute meeting alerts:
 *  - skill-manager.isSkillAvailable (pure fs checks, never spawns)
 *  - the scheduler's start decision (OFF line when the calendar skill isn't installed)
 *  - the ENOENT / "not available" classifier
 *  - pause on ENOENT (interval cleared, ONE plain line), silent on the next ticks,
 *    10-minute recheck, and a restart exactly once when the skill comes back
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { mock } = require('node:test');

// The scheduler and skill-manager load chains (sdk-chat, sounds, hub-secrets, mcp-stdio ...) read this install's own data/ at
// load time, which no test may touch. They are loaded from a throwaway COPY of lib/ instead (test/helpers/isolated-install.js).
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const iso = makeIsolatedInstall('mtgalerts-install-');
const skillManager = require(path.join(iso.lib, 'skills', 'skill-manager'));
const scheduler = require(path.join(iso.lib, 'scheduler'));

const GW_COMMAND = skillManager.SKILLS['google-workspace'].command; // 'google-workspace-mcp' (or GOOGLE_WORKSPACE_MCP_PATH)

// startScheduler() calls the module-internal loadAllTasks(), which scans <install>/workspaces
// (here the throwaway install's, never the real one), so the start-up tests create a TASKS.md
// fixture there and remove it again in their finally block. Without a task file startScheduler() returns early with
// "No tasks found" and never reaches the meeting-alert block.
const TEST_AGENT_DIR = path.join(iso.inst, 'workspaces', 'mtgalerts-test-agent');
const TEST_TASKS_FILE = path.join(TEST_AGENT_DIR, 'TASKS.md');

function createTestWorkspace() {
  fs.mkdirSync(TEST_AGENT_DIR, { recursive: true });
  fs.writeFileSync(TEST_TASKS_FILE, [
    '### test-meeting-prep',
    '- **trigger:** 10 minutes before each meeting',
    '- **action:** Test prep (never runs in these tests)',
    '- **enabled:** true',
    '',
  ].join('\n'));
}

function removeTestWorkspace() {
  try { fs.rmSync(TEST_AGENT_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
  // Remove the workspaces/ parent too when it is now empty, so a test run leaves no
  // stray directory behind (the clone had none before).
  try { fs.rmdirSync(path.dirname(TEST_AGENT_DIR)); } catch { /* not empty or gone: fine */ }
}

// ── Helpers ─────────────────────────────────────────────────────────────

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(file, contents = '#!/bin/sh\nexit 0\n') {
  fs.writeFileSync(file, contents, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

/** Capture console.log / console.warn / console.error for the duration of fn. */
async function captureLogs(fn) {
  const calls = { log: [], warn: [], error: [] };
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => calls.log.push(a.map(String).join(' '));
  console.warn = (...a) => calls.warn.push(a.map(String).join(' '));
  console.error = (...a) => calls.error.push(a.map(String).join(' '));
  try {
    await fn();
  } finally {
    Object.assign(console, orig);
  }
  return calls;
}

function linesContaining(lines, substr) {
  return lines.filter(l => l.includes(substr));
}

/**
 * Run fn with the fake timers active. With real timers the 30s calendar poll (and the 15s
 * first alert check) could fire while the tests run and talk to the network; fake timers
 * freeze them.
 *
 * Node 22's mock clock compares each timer's deadline against the clock's own reading of
 * Date.now at the moment tick() runs (not the time the timer was scheduled), so a test that
 * lets real time pass between scheduling and ticking would see its timers fire "early".
 * Pinning Date.now to a base captured when the cycle starts makes the clock's reading
 * constant, so only deadlines actually reached by tick() fire. The base is captured per
 * cycle (not once at module load) because real time passes between tests.
 *
 * The clock is also reset before enabling (see above): Node's mock timers carry over state
 * between enable() cycles in the same process, and a previous test's leftover timers can
 * cancel the next test's timers.
 */
async function withFakeTimers(fn) {
  mock.timers.reset();
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    await fn();
  } finally {
    mock.timers.reset();
    Date.now = realNow;
  }
}

/** Let microtasks/promises queued by fake timer callbacks settle. */
async function flushAsync() {
  await new Promise(resolve => setImmediate(resolve));
}

// ── isSkillAvailable ────────────────────────────────────────────────────

test('isSkillAvailable: executable named like the skill on a fake PATH -> true', () => {
  const dir = makeTempDir('mtgalerts-skill-ok-');
  try {
    writeExecutable(path.join(dir, GW_COMMAND));
    assert.strictEqual(skillManager.isSkillAvailable('google-workspace', { PATH: dir }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isSkillAvailable: empty PATH dir -> false', () => {
  const dir = makeTempDir('mtgalerts-skill-empty-');
  try {
    assert.strictEqual(skillManager.isSkillAvailable('google-workspace', { PATH: dir }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isSkillAvailable: unknown skill -> false (even with an executable on PATH)', () => {
  const dir = makeTempDir('mtgalerts-skill-unknown-');
  try {
    writeExecutable(path.join(dir, GW_COMMAND));
    assert.strictEqual(skillManager.isSkillAvailable('no-such-skill', { PATH: dir }), false);
    assert.strictEqual(skillManager.isSkillAvailable('', { PATH: dir }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isSkillAvailable: command is an absolute path to a missing file -> false', () => {
  const dir = makeTempDir('mtgalerts-skill-abs-');
  try {
    const missing = path.join(dir, 'definitely-not-installed-mcp');
    // A command containing '/' is checked as a path, regardless of PATH.
    assert.strictEqual(skillManager.isCommandExecutable(missing, { PATH: dir }), false);
    // Sanity: an executable at that path IS found.
    const present = path.join(dir, GW_COMMAND);
    writeExecutable(present);
    assert.strictEqual(skillManager.isCommandExecutable(present, { PATH: '' }), true);
    // And a bare name only counts via PATH.
    assert.strictEqual(skillManager.isCommandExecutable(GW_COMMAND, { PATH: dir }), true);
    assert.strictEqual(skillManager.isCommandExecutable(GW_COMMAND, { PATH: path.join(dir, 'other') }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Scheduler: start decision ───────────────────────────────────────────

test('scheduler: shouldStartMeetingAlerts is false when the calendar skill is not installed', () => {
  const dir = makeTempDir('mtgalerts-sched-off-');
  const origPath = process.env.PATH;
  process.env.PATH = dir; // an empty PATH dir: nothing can be spawned
  try {
    assert.strictEqual(scheduler.shouldStartMeetingAlerts(), false);
  } finally {
    process.env.PATH = origPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduler: start-up line says meeting alerts OFF when the skill is not installed', async () => {
  await withFakeTimers(async () => {
    const dir = makeTempDir('mtgalerts-sched-line-');
    const origPath = process.env.PATH;
    process.env.PATH = dir; // empty PATH dir: the skill can't run
    createTestWorkspace();
    try {
      const calls = await captureLogs(() => scheduler.startScheduler());
      const offLines = linesContaining(calls.log, 'meeting alerts: off (no calendar set up)');
      assert.strictEqual(offLines.length, 1, `expected exactly one OFF line, got: ${JSON.stringify(calls.log)}`);
      assert.strictEqual(linesContaining(calls.log, 'meeting alerts ON').length, 0);
      assert.strictEqual(linesContaining(calls.log, 'Starting 1-minute meeting alerts').length, 0);
      const state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, false);
      assert.strictEqual(state.firstCheckPending, false);
    } finally {
      removeTestWorkspace();
      process.env.PATH = origPath;
      scheduler.stopScheduler(); // clean slate: no timers from this run may leak into the next test
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('scheduler: with the skill installed the start-up line still says meeting alerts ON', async () => {
  await withFakeTimers(async () => {
    const dir = makeTempDir('mtgalerts-sched-on-');
    writeExecutable(path.join(dir, GW_COMMAND));
    const origPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}/nonexistent-dir-for-test`;
    createTestWorkspace();
    try {
      const calls = await captureLogs(() => scheduler.startScheduler());
      assert.strictEqual(linesContaining(calls.log, 'meeting alerts ON').length, 1, JSON.stringify(calls.log));
      assert.strictEqual(linesContaining(calls.log, 'Starting 1-minute meeting alerts (every 30s)').length, 1);
      assert.strictEqual(scheduler.getMeetingAlertState().intervalRunning, true);
      assert.strictEqual(scheduler.getMeetingAlertState().firstCheckPending, true);
    } finally {
      removeTestWorkspace();
      process.env.PATH = origPath;
      scheduler.stopScheduler(); // clean slate: no timers from this run may leak into the next test
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Scheduler: ENOENT classifier ────────────────────────────────────────

test('calendarSkillUnavailableReason: ENOENT / not configured / Unknown skill are "not available"; others are null', () => {
  const e1 = new Error('spawn google-workspace-mcp ENOENT');
  e1.code = 'ENOENT';
  const e2 = new Error('spawn google-workspace-mcp ENOENT');
  const e3 = new Error('skill google-workspace not configured');
  const e4 = new Error('Unknown skill: google-workspace');
  const other = new Error('connect ECONNREFUSED 127.0.0.1:9999');

  assert.ok(scheduler.calendarSkillUnavailableReason(e1));
  assert.ok(scheduler.calendarSkillUnavailableReason(e2));
  assert.ok(scheduler.calendarSkillUnavailableReason(e3));
  assert.ok(scheduler.calendarSkillUnavailableReason(e4));
  assert.strictEqual(scheduler.calendarSkillUnavailableReason(other), null);
  assert.strictEqual(scheduler.calendarSkillUnavailableReason(new Error('boom')), null);
  assert.strictEqual(scheduler.calendarSkillUnavailableReason(null), null);

  // Tagged errors are recognised by isCalendarSkillUnavailable; others are not.
  const tagged = scheduler.calendarSkillUnavailableReason(e1);
  assert.strictEqual(typeof tagged, 'string');
  assert.strictEqual(scheduler.isCalendarSkillUnavailable(new Error('x')), false);
  assert.strictEqual(scheduler.isCalendarSkillUnavailable(null), false);
});

// ── Scheduler: pause on ENOENT, silent re-checks, resume once ───────────

const PAUSE_LINE = '[scheduler] Meeting alerts paused: the calendar skill is not available (';

/**
 * The whole pause/resume lifecycle, driven through the scheduler's exported helpers.
 *
 * Tick schedule (fake clock, base t=0):
 *   t=0        startMeetingAlerts(): 15s first check + 60s interval
 *   t=15s      first check runs, fetch fails with ENOENT -> pause (interval cleared,
 *              one pause line, a 10-minute recheck timer scheduled at t=15s)
 *   t=10m      five quiet minutes: no line, no fetch, recheck still pending
 *   t=10m15s   recheck #1: skill gone -> still paused, recheck #2 scheduled at t=20m15s
 *   t=20m15s   recheck #2: skill back -> one resume line, alerts start again (once)
 */
test('scheduler: ENOENT on a fetch clears the interval, logs one pause line, stays silent, and resumes exactly once', async () => {
  // 1. Put a fake google-workspace-mcp on a private PATH.
  const dir = makeTempDir('mtgalerts-pause-');
  const exe = path.join(dir, GW_COMMAND);
  writeExecutable(exe);
  const origPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}/nonexistent-dir-for-test`;

  await withFakeTimers(async () => {
    // 2. Stub the skill's executeMcpTool: ENOENT while mode is 'enoent' (the bug scenario:
    //    the MCP program is not installed, so spawning it fails with ENOENT).
    let mode = 'enoent';
    const callsMade = { execute: 0 };
    const origExecute = skillManager.executeMcpTool;
    skillManager.executeMcpTool = async () => {
      callsMade.execute++;
      if (mode === 'enoent') {
        const err = new Error('spawn google-workspace-mcp ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      throw new Error('calendar unreachable (test)');
    };

    try {
      // Start the alerts, then let the 15s first check run — it fails with ENOENT (fake clock).
      const startCalls = await captureLogs(() => scheduler.startMeetingAlerts());
      assert.strictEqual(linesContaining(startCalls.log, 'Starting 1-minute meeting alerts (every 30s)').length, 1);
      assert.strictEqual(scheduler.getMeetingAlertState().intervalRunning, true);
      const firstCheckCalls = await captureLogs(async () => {
        mock.timers.tick(15 * 1000); // the 15s first check fires
        await flushAsync();
      });

      // 3. The first check hit ENOENT -> pause: interval cleared, ONE plain line, nothing else.
      const allLines = firstCheckCalls.log;
      assert.ok(callsMade.execute >= 1, 'the alert check should have fetched the calendar');
      const pauseLines = linesContaining(allLines, PAUSE_LINE);
      assert.strictEqual(pauseLines.length, 1, `expected one pause line, got: ${JSON.stringify(allLines)}`);
      assert.strictEqual(linesContaining(allLines, 'Calendar fetch error').length, 0);
      assert.strictEqual(linesContaining(allLines, 'MCP-stdio').length, 0);

      let state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, false, 'the 1-minute interval must be cleared');
      assert.strictEqual(state.firstCheckPending, false);
      assert.strictEqual(state.paused, true);
      assert.strictEqual(state.recheckPending, true, 'a 10-minute recheck timer must be pending');

      // 4. More minutes pass while still paused: no second line, no extra fetches, no extra timers.
      //    (The 10-minute recheck timer was scheduled at fake t=15s, so it fires at t=10min15s;
      //    tick to 10 minutes exactly and check the state before it.)
      const fetchesAfterPause = callsMade.execute;
      const quietCalls = await captureLogs(async () => {
        mock.timers.tick(9 * 60 * 1000 + 45 * 1000); // t = 10min
        await flushAsync();
      });
      assert.strictEqual(linesContaining(quietCalls.log, 'Meeting alerts').length, 0);
      assert.strictEqual(callsMade.execute, fetchesAfterPause, 'no further calendar fetches while paused');
      state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, false);
      assert.strictEqual(state.recheckPending, true);

      // 5. At the 10-minute recheck the skill is still gone (its directory is no longer on
      //    PATH) -> stay paused, another 10-minute timer. The recheck was scheduled inside
      //    the previous tick, so it fires when the clock reaches t=10min15s.
      process.env.PATH = path.join(dir, 'not-on-path'); // the skill's command no longer resolves
      const recheckGoneCalls = await captureLogs(async () => {
        mock.timers.tick(15 * 1000); // t = 10min15s: the recheck fires
        await flushAsync();
      });
      assert.strictEqual(linesContaining(recheckGoneCalls.log, 'Meeting alerts resumed').length, 0);
      assert.strictEqual(linesContaining(recheckGoneCalls.log, 'Starting 1-minute meeting alerts').length, 0);
      state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.paused, true);
      assert.strictEqual(state.recheckPending, true);

      // 6. The skill becomes available (its directory is back on PATH): the next recheck
      //    restarts the alerts — exactly once. The second recheck was scheduled inside step
      //    5's tick at t=10min15s, so it fires at t=20min15s; the clock is at t=10min15s,
      //    so one 10-minute tick lands exactly on it. (Node 22's mock timers fire a timer
      //    scheduled inside a tick only on a LATER tick whose deadline it reaches.)
      process.env.PATH = dir; // the executable is on PATH again
      mode = 'other'; // fetches would no longer fail with ENOENT if any ran
      const recheckCalls = await captureLogs(async () => {
        mock.timers.tick(10 * 60 * 1000); // t = 20min15s: the second recheck fires
        await flushAsync();
      });
      const resumedLines = linesContaining(recheckCalls.log, 'Meeting alerts resumed');
      assert.strictEqual(resumedLines.length, 1, `expected one resume line, got: ${JSON.stringify(recheckCalls.log)}`);
      assert.strictEqual(linesContaining(recheckCalls.log, 'Starting 1-minute meeting alerts (every 30s)').length, 1);

      state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.paused, false);
      assert.strictEqual(state.intervalRunning, true);
      assert.strictEqual(state.recheckPending, false);

      // 7. No duplicate intervals: a second pause + recheck cycle still leaves exactly one interval.
      const againCalls = await captureLogs(async () => {
        scheduler.pauseMeetingAlerts('test');
        await flushAsync();
        mock.timers.tick(10 * 60 * 1000);
        await flushAsync();
      });
      assert.strictEqual(linesContaining(againCalls.log, PAUSE_LINE).length, 1);
      assert.strictEqual(linesContaining(againCalls.log, 'Meeting alerts resumed').length, 1);
      state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, true);
      assert.strictEqual(state.paused, false);
      assert.strictEqual(state.recheckPending, false);

      // 8. Stop clears everything, including a pending recheck timer.
      await captureLogs(() => {
        scheduler.pauseMeetingAlerts('test');
        scheduler.stopScheduler();
      });
      state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, false);
      assert.strictEqual(state.firstCheckPending, false);
      assert.strictEqual(state.recheckPending, false);
      assert.strictEqual(state.paused, false);
    } finally {
      skillManager.executeMcpTool = origExecute;
    }
  });

  process.env.PATH = origPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('scheduler: a non-ENOENT calendar error keeps today\'s behaviour (no pause, interval stays)', async () => {
  await withFakeTimers(async () => {
    const dir = makeTempDir('mtgalerts-other-');
    writeExecutable(path.join(dir, GW_COMMAND));
    const origPath = process.env.PATH;
    process.env.PATH = dir;

    const origExecute = skillManager.executeMcpTool;
    skillManager.executeMcpTool = async () => { throw new Error('calendar API timeout (test)'); };

    try {
      await captureLogs(() => scheduler.startMeetingAlerts());
      const calls = await captureLogs(async () => {
        mock.timers.tick(60 * 1000);
        await new Promise(resolve => setImmediate(resolve));
      });
      assert.strictEqual(linesContaining(calls.log, 'Meeting alerts paused').length, 0);
      const state = scheduler.getMeetingAlertState();
      assert.strictEqual(state.intervalRunning, true);
      assert.strictEqual(state.paused, false);
      assert.strictEqual(state.recheckPending, false);
    } finally {
      skillManager.executeMcpTool = origExecute;
      process.env.PATH = origPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Cleanup ─────────────────────────────────────────────────────────────

test('cleanup: stop the scheduler', () => {
  scheduler.stopScheduler();
  assert.ok(true);
});