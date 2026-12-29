'use strict';
// sandbox.exec keeps its own timer: when it fires, the command's process group is killed inside the box and the result
// says timedOut (and killed only when the box confirmed). Stop and ordinary results behave as before.
// Docker is always a stand-in; the last test runs the real in-box script on this host without Docker.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('sandbox-timeout-iso-');
const L = (p) => require(path.join(ISO.lib, p));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-timeout-'));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(10); } return false; }
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }   // a zombie is gone
};
const isKill = (c) => c.args[0] === 'exec' && c.args[2] === 'bash' && c.args[3] === '-c' && String(c.args[4]).includes('hub-kill-done');
const isCmd = (c) => c.args[0] === 'exec' && c.args.includes('setsid');

function setup(dockerFor, extra = {}) {
  const { createSandbox } = L('sandbox');
  const calls = [];
  const docker = (args, opts) => {
    const c = { args, opts }; calls.push(c);
    if (args[0] === 'inspect') return Promise.resolve({ stdout: 'running\n', stderr: '' });
    return dockerFor(c, calls);
  };
  const dir = tmp();
  const creds = path.join(dir, 'c.json'); fs.writeFileSync(creds, '{}');
  const sb = createSandbox({ docker, wrapperDir: path.join(dir, 'w'), credentialsFile: creds, uid: 1000, gid: 1000, log: () => {}, workspaceFor: (a) => path.join(dir, 'ws', a.name), isMemberOwned: () => true, rootsFor: () => [dir], ...extra });
  const agent = { name: 'boxed', owner: 'sam', model: 'claude-sdk/claude-haiku-5-5' };
  fs.mkdirSync(path.join(dir, 'ws', 'boxed'), { recursive: true });
  return { sb, agent, calls, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const ok = (stdout = '') => Promise.resolve({ stdout, stderr: '' });

test('timeout: the group is killed in the box, the result says timedOut + killed with the partial output', async () => {
  let release = null;
  const s = setup((c, calls) => {
    if (isCmd(c)) return new Promise((resolve) => { release = () => resolve({ stdout: 'partial\n', stderr: 'a warning\nsetsid: child 41 did not exit normally: Success\n' }); });
    if (isKill(c)) { setTimeout(() => release && release(), 20); return ok('hub-kill-done\n'); }   // the box ends the command only after the kill arrived
    return ok();
  });
  const r = await s.sb.exec(s.agent, 'sleep 100', { timeoutMs: 150 });
  assert.deepStrictEqual([r.timedOut, r.killed, r.code, r.stdout], [true, true, null, 'partial\n']);
  assert.strictEqual(r.stderr, 'a warning\n', 'setsid\'s own line about the killed child is left out');
  const cmd = s.calls.find(isCmd), kills = s.calls.filter(isKill);
  assert.strictEqual(kills.length, 1);
  const pidFile = cmd.args[cmd.args.indexOf('-c') + 1].match(/echo \$\$ > (\/tmp\/\.hub-exec-[0-9a-f]+\.pid)/)[1];
  const k = kills[0];
  assert.deepStrictEqual(k.args.slice(0, 4), ['exec', 'hub-agent-boxed', 'bash', '-c']);
  assert.ok(k.args[4].includes(pidFile), 'the kill names the wrapper\'s pid file');
  assert.ok(/kill -TERM -- -\$p/.test(k.args[4]) && /kill -KILL -- -\$p/.test(k.args[4]));
  assert.deepStrictEqual(k.args[4].match(/kill -\w+ -- \S+/g).map(x => x.replace(/^kill -(\w+).*(-\$p)$/, '$1 $2')), ['TERM -$p', 'KILL -$p'], 'only TERM and KILL, to the group');
  assert.strictEqual(k.opts.timeout, 15000);
  assert.ok(cmd.opts.timeout > 150, 'the local docker client outlives the limit');
  s.cleanup();
});

test('a command that ends just before the limit gives a normal result and no kill', async () => {
  const s = setup((c) => isCmd(c) ? sleep(150).then(() => ({ stdout: 'fine\n', stderr: '' })) : ok());
  const r = await s.sb.exec(s.agent, 'echo fine', { timeoutMs: 300 });
  assert.deepStrictEqual([r.code, r.stdout, r.timedOut], [0, 'fine\n', undefined]);
  await sleep(450);
  assert.ok(!s.calls.some(isKill), 'no kill, not even after the limit passed');
  s.cleanup();
});

test('kill with empty stdout, a rejection or a synchronous throw: still timedOut, killed false', async () => {
  for (const how of ['empty', 'reject', 'throw']) {
    let release = null;
    const s = setup((c) => {
      if (isCmd(c)) return new Promise((resolve) => { release = () => resolve({ stdout: 'some', stderr: '' }); });
      if (isKill(c)) {
        setTimeout(() => release && release(), 10);
        if (how === 'throw') throw new Error('docker gone');
        return how === 'reject' ? Promise.reject(new Error('exec failed')) : ok('');
      }
      return ok();
    });
    const r = await s.sb.exec(s.agent, 'sleep 100', { timeoutMs: 100 });
    assert.deepStrictEqual([r.timedOut, r.killed, r.code, r.stdout], [true, false, null, 'some'], how);
    s.cleanup();
  }
});

test('the kill script confirms only what it can know: no usable pid (a full /tmp in the box) is not confirmed', { skip: process.platform !== 'linux' && 'needs Linux' }, async () => {
  const s = setup((c) => isCmd(c) ? new Promise(() => {}) : ok(), { timeoutGraceMs: 50 });
  await s.sb.exec(s.agent, 'sleep 100', { timeoutMs: 50 });
  const script = s.calls.find(isKill).args[4];
  const run = (dir) => spawnSync('bash', ['-c', script.split('/tmp/.hub-exec-').join(`${dir}/.hub-exec-`)], { encoding: 'utf8' }).stdout;
  const none = path.join(s.dir, 'none'), empty = path.join(s.dir, 'empty');
  fs.mkdirSync(none); fs.mkdirSync(empty);
  assert.strictEqual(run(none), '', 'no pid file: nothing was signalled');
  assert.ok(fs.readdirSync(none).some(f => f.endsWith('.cancel')), 'the marker stays for a wrapper that starts late');
  fs.writeFileSync(path.join(empty, script.match(/\.hub-exec-[0-9a-f]+\.pid/)[0]), '');
  assert.strictEqual(run(empty), '', 'empty pid file: nothing was killed, so nothing is confirmed');
  for (const bad of ['1\n', '0\n', '-5\n', 'x\n', '12 34\n', '123']) {   // the last one: cut off before its newline
    fs.writeFileSync(path.join(empty, script.match(/\.hub-exec-[0-9a-f]+\.pid/)[0]), bad);
    // kill is replaced by a function that reports the call: a wrong pid must never be signalled
    const r = spawnSync('bash', ['-c', 'kill() { echo SIGNALLED; }; ' + script.split('/tmp/.hub-exec-').join(`${empty}/.hub-exec-`)], { encoding: 'utf8' });
    assert.strictEqual(r.stdout, '', `pid file ${JSON.stringify(bad)}: no signal, not confirmed`);
  }
  fs.writeFileSync(path.join(empty, script.match(/\.hub-exec-[0-9a-f]+\.pid/)[0]), '123\n');
  const good = spawnSync('bash', ['-c', 'kill() { echo "$*"; }; ' + script.split('/tmp/.hub-exec-').join(`${empty}/.hub-exec-`)], { encoding: 'utf8' });
  assert.strictEqual(good.stdout, '-TERM -- -123\n-KILL -- -123\nhub-kill-done\n', 'a whole pid: that group only, then confirmed');
  s.cleanup();
});

test('a run that never settles: exec returns after the grace, not never', async () => {
  const s = setup((c) => isCmd(c) ? new Promise(() => {}) : ok('hub-kill-done\n'), { timeoutGraceMs: 100 });
  const t0 = Date.now();
  const r = await s.sb.exec(s.agent, 'sleep 100', { timeoutMs: 100 });
  const took = Date.now() - t0;
  assert.deepStrictEqual([r.timedOut, r.code, r.stdout, r.stderr], [true, null, '', '']);
  assert.ok(took >= 250 && took < 3000, `took ${took} ms (limit 100 + grace 100 + 2000 cap = about 2200)`);
  s.cleanup();
});

test('Stop before the limit works as before and no timeout kill follows; Stop during the wait answers at once', async () => {
  const s = setup((c) => isCmd(c) ? new Promise(() => {}) : ok('hub-kill-done\n'));
  const ac = new AbortController();
  const p = s.sb.exec(s.agent, 'sleep 100', { timeoutMs: 300, signal: ac.signal });
  assert.ok(await until(() => s.calls.some(isCmd)));
  assert.strictEqual(s.calls.find(isCmd).opts.signal, ac.signal);
  ac.abort();
  const r = await p;
  assert.deepStrictEqual([r.aborted, r.code], [true, null]);
  await sleep(450);
  assert.strictEqual(s.calls.filter(isKill).length, 1, 'only the Stop kill, no timeout kill');
  s.cleanup();

  // Stop while the timeout wait is running: answered at once, no second kill
  const s2 = setup((c) => isCmd(c) || isKill(c) ? new Promise(() => {}) : ok(), { timeoutGraceMs: 5000 });
  const ac2 = new AbortController();
  const p2 = s2.sb.exec(s2.agent, 'sleep 100', { timeoutMs: 80, signal: ac2.signal });
  assert.ok(await until(() => s2.calls.some(isKill)), 'the timeout kill started');
  const t0 = Date.now();
  ac2.abort();
  const r2 = await p2;
  assert.ok(Date.now() - t0 < 500);
  assert.deepStrictEqual([r2.aborted, r2.code], [true, null]);
  assert.strictEqual(s2.calls.filter(isKill).length, 1, 'one kill call only');
  s2.cleanup();
});

test('a run that went over 1 MB of output: overflow, one kill of the same pid file, killed only when confirmed; Stop during that wait answers at once', async () => {
  const over = () => Promise.reject(Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: 'big', stderr: '' }));
  for (const confirmed of [true, false]) {
    const s = setup((c) => isCmd(c) ? over() : isKill(c) ? ok(confirmed ? 'hub-kill-done\n' : '') : ok());
    const r = await s.sb.exec(s.agent, 'yes', { timeoutMs: 5000 });
    assert.deepStrictEqual(r, { stdout: 'big', stderr: '', code: null, overflow: true, killed: confirmed });
    const cmd = s.calls.find(isCmd), kills = s.calls.filter(isKill);
    assert.strictEqual(kills.length, 1, 'exactly one kill call');
    const pidFile = cmd.args[cmd.args.indexOf('-c') + 1].match(/echo \$\$ > (\/tmp\/\.hub-exec-[0-9a-f]+\.pid)/)[1];
    assert.ok(kills[0].args[4].includes(pidFile), 'the kill names the same pid file');
    s.cleanup();
  }
  // Stop while the kill after an overflow is still running: answered at once
  const s2 = setup((c) => isCmd(c) ? over() : isKill(c) ? new Promise(() => {}) : ok(), { timeoutGraceMs: 5000 });
  const ac = new AbortController();
  const p = s2.sb.exec(s2.agent, 'yes', { timeoutMs: 5000, signal: ac.signal });
  assert.ok(await until(() => s2.calls.some(isKill)), 'the kill started');
  const t0 = Date.now();
  ac.abort();
  const r2 = await p;
  assert.ok(Date.now() - t0 < 500);
  assert.deepStrictEqual([r2.aborted, r2.code], [true, null]);
  assert.strictEqual(s2.calls.filter(isKill).length, 1, 'one kill call only');
  s2.cleanup();
});

test('a rejected run before the limit: the exit code is kept, a rejection without one is code 1 with a message that hides the docker line', async () => {
  let mode = 'exit';
  const s = setup((c) => {
    if (!isCmd(c)) return ok();
    if (mode === 'exit') return Promise.reject(Object.assign(new Error('Command failed'), { code: 3, stdout: 'o', stderr: 'bad' }));
    if (mode === 'empty') return Promise.reject(Object.assign(new Error('Command failed: docker exec secret-args'), { code: 3, stdout: '', stderr: '' }));
    if (mode === 'enoent') return Promise.reject(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }));
    return Promise.reject(Object.assign(new Error('Command failed: docker exec secret-args'), { code: null, signal: 'SIGKILL', stdout: 'some', stderr: '' }));
  });
  const b = await s.sb.exec(s.agent, 'exit 3', { timeoutMs: 5000 });
  assert.deepStrictEqual([b.code, b.stdout, b.stderr, b.timedOut], [3, 'o', 'bad', undefined]);
  mode = 'empty';
  const c = await s.sb.exec(s.agent, 'exit 3', { timeoutMs: 5000 });
  assert.deepStrictEqual(c, { stdout: '', stderr: '', code: 3 });
  mode = 'enoent';
  const d = await s.sb.exec(s.agent, 'echo', { timeoutMs: 5000 });
  assert.deepStrictEqual(d, { stdout: '', stderr: 'spawn docker ENOENT', code: 1 });
  mode = 'signal';
  const e = await s.sb.exec(s.agent, 'echo', { timeoutMs: 5000 });
  assert.deepStrictEqual([e.code, e.stdout], [1, 'some']);
  assert.ok(e.stderr && !e.stderr.includes('docker exec') && !e.stderr.includes('secret-args'), e.stderr);
  assert.deepStrictEqual(Object.keys(e).sort(), ['code', 'stderr', 'stdout']);
  assert.ok(!s.calls.some(isKill));
  s.cleanup();
});

test('a docker that throws synchronously: exec does not reject, it gives code 1 and the message', async () => {
  const s = setup((c) => { if (isCmd(c)) throw new Error('docker gone'); return ok(); });
  const r = await s.sb.exec(s.agent, 'echo', { timeoutMs: 5000 });
  assert.deepStrictEqual(r, { stdout: '', stderr: 'docker gone', code: 1 });
  s.cleanup();
});

const HAS_SETSID = process.platform === 'linux' && !spawnSync('setsid', ['--version']).error;
test('the real kill script on this host: the command\'s group dies, an unrelated process lives', { skip: !HAS_SETSID && 'needs Linux setsid' }, async () => {
  // a docker stand-in that really runs what comes after the container name
  let bg = null;
  const real = async (c) => {
    const a = c.args;
    if (a[0] !== 'exec') return ok();
    // The 700 ms limit runs from the call of exec, not from the start of the shell: on a busy computer the shell may not have
    // run yet when the limit fires, and the kill then (rightly) cancels a command that never printed. The kill is held back
    // until the command is really running (it has written the pid of its background child), so the test still proves
    // the kill of a running group.
    if (isKill(c)) await until(() => { try { return /\n$/.test(fs.readFileSync(bg, 'utf8')); } catch { return false; } }, 30000);
    let i = 1, cwd = process.cwd();
    while (a[i] === '-w' || a[i] === '-e') { if (a[i] === '-w') cwd = a[i + 1]; i += 2; }
    const rest = a.slice(i + 1);
    return new Promise((resolve) => {
      const ch = spawn(rest[0], rest.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      ch.stdout.on('data', d => { stdout += d; }); ch.stderr.on('data', d => { stderr += d; });
      ch.on('close', () => resolve({ stdout, stderr }));
      ch.on('error', () => resolve({ stdout, stderr }));
    });
  };
  const s = setup(real);
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  bg = path.join(s.dir, 'bg.pid');
  try {
    const r = await s.sb.exec(s.agent, `echo partial; sleep 30 & echo $! > ${bg}; sleep 30`, { timeoutMs: 700 });
    assert.ok(r.stdout.includes('partial'), JSON.stringify(r));
    assert.deepStrictEqual([r.timedOut, r.killed, r.code], [true, true, null]);
    const pid = Number(fs.readFileSync(bg, 'utf8').trim());
    assert.ok(pid > 1);
    assert.ok(await until(() => !alive(pid), 2000), 'the background child is gone');
    assert.ok(alive(other.pid), 'the unrelated process still runs');
  } finally {
    try { process.kill(other.pid, 'SIGKILL'); } catch {}
    s.cleanup();
  }
});

test('real execFile with maxBuffer 1 MB: `yes` is overflow, killed, and nothing of its group is left', { skip: !HAS_SETSID && 'needs Linux setsid' }, async () => {
  const { execFile } = require('child_process');
  // a docker stand-in that really runs what comes after the container name, through execFile with the caller's own options
  const real = (c) => {
    const a = c.args;
    if (a[0] !== 'exec') return ok();
    let i = 1, cwd = process.cwd();
    while (a[i] === '-w' || a[i] === '-e') { if (a[i] === '-w') cwd = a[i + 1]; i += 2; }
    const rest = a.slice(i + 1);
    return new Promise((resolve, reject) => {
      execFile(rest[0], rest.slice(1), { cwd, maxBuffer: c.opts.maxBuffer, timeout: c.opts.timeout }, (err, stdout, stderr) => err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr }));
    });
  };
  const s = setup(real);
  const bg = path.join(s.dir, 'bg.pid'), sh = path.join(s.dir, 'sh.pid');
  try {
    const r = await s.sb.exec(s.agent, `echo $$ > ${sh}; sleep 30 & echo $! > ${bg}; yes 0123456789`, { timeoutMs: 20000 });
    assert.deepStrictEqual([r.overflow, r.killed, r.code, r.timedOut], [true, true, null, undefined], JSON.stringify({ ...r, stdout: r.stdout.length }));
    assert.ok(r.stdout.startsWith('0123456789\n'));
    for (const f of [sh, bg]) {
      const pid = Number(fs.readFileSync(f, 'utf8').trim());
      assert.ok(pid > 1);
      assert.ok(await until(() => !alive(pid), 2000), `${f}: gone`);
    }
  } finally {
    s.cleanup();
  }
});
