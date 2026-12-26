'use strict';
// Lockbox watch: when its tracer (strace) fails in the middle of a run, the watched command runs on with its own result and the log
// says it was not watched to the end; where the tracer's end does end the command, the result says so. Nothing is started twice.
// The tests end strace themselves (the command kills its own tracer), so they do not wait for the rare strace error to happen.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HELPER = path.join(__dirname, '..', 'lib', 'lockbox', 'lockbox-run.py');
const PY = '/usr/bin/python3';
const STRACE = '/usr/bin/strace';
let noBox = false;
if (process.platform !== 'linux') noBox = 'the box only exists on Linux';
else if (!fs.existsSync(PY)) noBox = PY + ' is missing';
let skip = noBox || (!fs.existsSync(STRACE) && STRACE + ' is missing, so the watch tests cannot run');
if (!skip) {
  const m = /^TracerPid:\s*(\d+)/m.exec(fs.readFileSync('/proc/self/status', 'utf8'));
  if (m && m[1] !== '0') skip = 'this test runs strace and cannot run inside a traced process (TracerPid ' + m[1] + ')';
}
if (!skip) {
  const pr = cp.spawnSync(STRACE, ['-f', '-qq', '-o', '/dev/null', '-e', 'trace=none', '--', '/bin/true'], { stdio: 'ignore', timeout: 10000 });
  if (pr.status !== 0) skip = 'strace cannot trace here';
}

const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } } });
function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lockbox-tracer-'));
  made.push(root);
  const fx = { root, A: path.join(root, 'A'), tmp: path.join(root, 'tmp'), log: path.join(root, 'logs', 'watch.jsonl') };
  fs.mkdirSync(fx.A); fs.mkdirSync(fx.tmp);
  return fx;
}
function start(fx, script, test, detached) {
  const prof = { v: 1, mode: 'watch', agent: 'sam', tool: 'Bash', writes: [fx.A], writeHoles: [], readHoles: [], devWrites: ['/dev/null'], env: null,
    cwdFile: null, blockUnixSockets: true, blockIoUring: true, log: { path: fx.log, max: 50 }, label: 'sh -c test', test: Object.assign({ graceMs: 1500 }, test) };
  const c = cp.spawn(PY, ['-I', '-S', HELPER, '--profile-b64', Buffer.from(JSON.stringify(prof)).toString('base64'), '--', 'sh', '-c', script],
    { cwd: fx.A, env: Object.assign({}, process.env, { TMPDIR: fx.tmp }), stdio: ['ignore', 'pipe', 'pipe'], detached: !!detached });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { err += d; });
  return { c, done: new Promise((resolve) => c.on('exit', (code, sig) => setTimeout(() => resolve({ code, sig, out, err }), 50))) };
}
const run = (fx, script, test) => start(fx, script, test).done;
const log = (fx) => (fs.existsSync(fx.log) ? fs.readFileSync(fx.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const watchLines = (fx) => log(fx).filter((e) => /^watch-/.test(e.rule));
const lines = (fx, name) => { try { return fs.readFileSync(path.join(fx.A, name), 'utf8').split('\n').filter(Boolean); } catch (e) { return []; } };
const traceDirs = (fx) => { try { return fs.readdirSync(path.join(fx.tmp, 'lockbox-watch-' + process.getuid())).filter((n) => n.startsWith('w-')); } catch (e) { return []; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) return false; await sleep(40); } return true; }
const alive = (pid) => { try { return !/^State:\s+[ZX]/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch (e) { return false; } };
const ENDED = /lockbox: the watch ended this command, not the command itself/;
// the command ends its own tracer, and waits until it is really gone
const TRACER = "t=$(awk '/^TracerPid:/{print $2}' /proc/self/status); ";
const endTracer = (sig) => TRACER + 'test "$t" -gt 1 || exit 90; kill -' + sig + ' $t; while kill -0 $t 2>/dev/null && ! grep -q "^State:.Z" /proc/$t/status 2>/dev/null; do :; done; ';
const END_TRACER = endTracer(9);

describe('lockbox watch: the tracer fails', { skip }, () => {
  it('the command runs on with its own exit code; one line says the rest was not watched; the trace folder goes', async () => {
    const fx = fixture();
    const r = await run(fx, 'echo start >> started; ' + END_TRACER + 'sleep 0.2; echo end >> ended; exit 7');
    assert.strictEqual(r.code, 7, JSON.stringify(r));
    assert.deepStrictEqual([lines(fx, 'started'), lines(fx, 'ended')], [['start'], ['end']]);   // once, and to its end
    assert.deepStrictEqual(watchLines(fx).map((e) => e.rule), ['watch-stopped']);
    assert.match(watchLines(fx)[0].reason, /the rest of this command was not watched/);
    assert.doesNotMatch(r.err, ENDED);
    assert.deepStrictEqual(traceDirs(fx), []);
  });

  it('several long-running children survive too, and none is left stopped', async () => {
    const fx = fixture();
    const child = 'for k in 1 2 3 4 5 6 7 8 9 10; do sleep 0.1; done; echo done >> kids; ';
    const r = await run(fx, `for i in 1 2 3 4 5 6; do ( ${child}) & echo $! >> pids; done; sleep 0.3; ${END_TRACER}` +
      'for p in $(cat pids); do awk \'/^(State|TracerPid):/{printf "%s ", $2} END{print ""}\' /proc/$p/status >> states; done; wait; exit 3');
    assert.strictEqual(r.code, 3, JSON.stringify(r));
    assert.strictEqual(lines(fx, 'kids').length, 6);
    assert.strictEqual(lines(fx, 'states').length, 6);
    for (const s of lines(fx, 'states')) assert.match(s, /^[SRD] 0 /, 'state and tracer: ' + s);
    assert.deepStrictEqual(watchLines(fx).map((e) => e.rule), ['watch-stopped']);
  });

  it('a cancel still ends the command after the tracer failed, and killing the group (the time limit) ends everything', async () => {
    const fx = fixture();
    let s = start(fx, END_TRACER + 'echo $$ >> up; exec sleep 30', {}, true);
    assert.ok(await until(() => lines(fx, 'up').length, 8000), 'the command never came up');
    s.c.kill('SIGTERM');
    let r = await s.done;
    assert.strictEqual(r.sig, 'SIGTERM', JSON.stringify(r));
    assert.ok(!alive(lines(fx, 'up')[0]));
    const fx2 = fixture();
    s = start(fx2, 'sleep 30 & echo $! >> up; ' + END_TRACER + 'echo $$ >> up; wait', {}, true);
    assert.ok(await until(() => lines(fx2, 'up').length === 2, 8000), 'the command never came up');
    process.kill(-s.c.pid, 'SIGKILL');
    r = await s.done;
    assert.strictEqual(r.sig, 'SIGKILL');
    assert.ok(await until(() => lines(fx2, 'up').every((p) => !alive(p)), 3000), 'a process of the command lives on');
  });

  it('where the end of the tracer ends the command (seccomp-bpf), the result says so, and nothing is started again', async () => {
    const fx = fixture();
    const r = await run(fx, 'echo start >> started; ' + endTracer('TERM') + 'sleep 5; echo end >> ended', { forceSeccomp: true });
    assert.strictEqual(r.sig, 'SIGKILL', JSON.stringify(r));
    assert.match(r.err, ENDED);
    assert.deepStrictEqual([lines(fx, 'started'), lines(fx, 'ended')], [['start'], []]);
    assert.deepStrictEqual(watchLines(fx).map((e) => e.rule), ['watch-stopped']);
    assert.match(watchLines(fx)[0].reason, /that ended this command/);
  });

  it('tracer and command both killed by signal 9: the result names the watch only when the command was seen to outlive it', async () => {
    const fx = fixture();
    const r = await run(fx, 'echo start >> started; ' + END_TRACER + 'sleep 5', { forceSeccomp: true });
    assert.strictEqual(r.sig, 'SIGKILL', JSON.stringify(r));
    const why = watchLines(fx).map((e) => e.reason).join();
    if (/that ended this command/.test(why)) assert.match(r.err, ENDED);
    else { assert.match(why, /what ended the command is not known/); assert.match(r.err, /were both killed \(signal 9\)/); assert.doesNotMatch(r.err, ENDED); }
    assert.deepStrictEqual(lines(fx, 'started'), ['start']);
  });

  it('a command that is killed by its own signal 9, or simply fails, is not blamed on the watch', async () => {
    for (const test of [{}, { forceSeccomp: true }]) {
      for (const [script, want] of [['kill -9 $$', 'SIGKILL'], ['exit 1', 1], ['kill -TERM $$', 'SIGTERM'], ['(sleep 0.3; exit 0) & kill -9 $$', 'SIGKILL']]) {
        const fx = fixture();
        const r = await run(fx, script, test);
        assert.strictEqual(r.sig || r.code, want, script + JSON.stringify(r));
        assert.doesNotMatch(r.err, ENDED, script);
        assert.ok(!watchLines(fx).some((e) => e.rule === 'watch-stopped'), script + JSON.stringify(log(fx)));
      }
    }
  });

  it('a process left running that hands over to a new one is not taken for ended when the tracer then fails', async () => {
    const fx = fixture();
    const r = await run(fx, TRACER + 'echo $t > tracer; sh -c "sleep 1.5; (exec sleep 8) & echo \\$! > next" & exit 0', { graceMs: 200 });
    assert.strictEqual(r.code, 0, JSON.stringify(r));
    assert.ok(await until(() => lines(fx, 'next').length, 6000));
    await sleep(1600);
    process.kill(Number(lines(fx, 'tracer')[0]), 'SIGKILL');
    assert.ok(await until(() => watchLines(fx).some((e) => e.rule === 'watch-stopped'), 3000), JSON.stringify(log(fx)));
    assert.ok(alive(lines(fx, 'next')[0]));
    assert.ok(!watchLines(fx).some((e) => e.rule === 'watch-leftovers-ended'));
  });

  it('processes left running outlive a tracer that fails later, and the log does not say they ended', async () => {
    const fx = fixture();
    const r = await run(fx, TRACER + 'echo $t > tracer; sleep 6 & echo $! > left; exit 0', { graceMs: 200 });
    assert.strictEqual(r.code, 0, JSON.stringify(r));
    assert.ok(await until(() => watchLines(fx).some((e) => e.rule === 'watch-leftovers'), 3000));
    await sleep(600);
    process.kill(Number(lines(fx, 'tracer')[0]), 'SIGKILL');
    assert.ok(await until(() => watchLines(fx).some((e) => e.rule === 'watch-stopped'), 3000), JSON.stringify(log(fx)));
    assert.ok(alive(lines(fx, 'left')[0]), 'the process left running died with the tracer');
    assert.ok(!watchLines(fx).some((e) => e.rule === 'watch-leftovers-ended'));
    assert.ok(await until(() => traceDirs(fx).length === 0, 3000), 'the trace folder stays');
  });
});

// Which mode is used: a stand-in for strace says its version, notes its options and runs the command itself (nothing is traced)
describe('lockbox watch: the faster mode only with a strace that has the fix', { skip: noBox }, () => {
  it('--seccomp-bpf from 7.4 on; without it for older ones and when the version cannot be read; the command runs once', async () => {
    for (const [says, want] of [['strace -- version 6.8', false], ['strace -- version 7.3', false], ['strace -- version 7.4', true], ['strace -- version 7.10', true],
      ['strace -- version 8.0', true], ['strace -- version 6.19', false], ['hello', false], ['', false]]) {
      const fx = fixture();
      const bin = path.join(fx.root, 'strace');
      fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = -V ]; then echo '${says}'; exit 0; fi\necho "$*" >> '${fx.root}/args'\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
      const r = await run(fx, 'echo start >> started; exit 4', { strace: bin });
      assert.strictEqual(r.code, 4, says + JSON.stringify(r));
      const calls = fs.readFileSync(path.join(fx.root, 'args'), 'utf8').split('\n').filter((l) => l.includes(' -f '));
      assert.strictEqual(calls.length, 2, says);   // the short trial and the real run
      for (const c of calls) assert.strictEqual(c.includes('--seccomp-bpf'), want, says + ': ' + c);
      assert.deepStrictEqual(lines(fx, 'started'), ['start'], says);
      assert.ok(!log(fx).some((e) => e.rule === 'watch-fallback'), says);
    }
  });
});
