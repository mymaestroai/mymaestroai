'use strict';
// A command in the link box that runs out of time or prints too much is killed in the box, and the tools say so.
// Docker is always a stand-in; the last tests spawn the in-box wrapper on this host without Docker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createLinkBox } = require('../lib/net/link-box');
const work = require('../lib/net/work-tools');
const { KILL_DONE } = require('../lib/box-exec');

const INST = 'abcd0123';
const NAME = `mm-link-${INST}-peer-a-link1-abcd1234ef56`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isKill = (c) => c.args[0] === 'exec' && c.args[4] === 'bash' && String(c.args[6]).includes(KILL_DONE);
const isCmd = (c) => c.args.includes('setsid');

// dockerFor(call) answers the command; the kill answers killOut (the box's confirmation)
function setup({ cmd, killOut = KILL_DONE + '\n', killThrows = false } = {}) {
  const calls = [];
  const run = (args, opts) => {
    const c = { args, opts }; calls.push(c);
    if (isKill(c)) return killThrows ? Promise.reject(new Error('no docker')) : Promise.resolve({ stdout: killOut, stderr: '', code: 0 });
    return cmd(c);
  };
  const box = createLinkBox({ run, hubHome: fs.mkdtempSync(path.join(os.tmpdir(), 'lbt-')), installTag: INST, timeoutGraceMs: 50 });
  return { box, calls };
}
const never = () => new Promise(() => {});
const pidFileOf = (c) => /\/tmp\/\.hub-exec-[0-9a-f]+\.pid/.exec(c.args[11] || c.args[6])[0];

test('timeout: timedOut and killed, the kill names the same pid file, box and user; the client outlives the limit', async () => {
  const { box, calls } = setup({ cmd: () => never() });
  const r = await box.exec(NAME, ['sleep', '30'], { timeoutMs: 100 });
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.killed, true);
  assert.strictEqual(r.code, null);
  assert.strictEqual(r.timeoutMs, 100);
  const cmd = calls.find(isCmd), kill = calls.find(isKill);
  assert.ok(cmd.opts.timeout > 100);
  assert.deepStrictEqual(kill.args.slice(0, 6), ['exec', '-u', '10001:10001', NAME, 'bash', '-c']);
  assert.ok(kill.args[6].includes(pidFileOf(cmd)), 'same pid file');
  assert.strictEqual(kill.opts.timeout, 15000);
});

test('timeout the box does not confirm: killed is false', async () => {
  for (const s of [setup({ cmd: () => never(), killOut: '' }), setup({ cmd: () => never(), killThrows: true })]) {
    const r = await s.box.exec(NAME, ['sleep', '30'], { timeoutMs: 50 });
    assert.strictEqual(r.timedOut, true);
    assert.strictEqual(r.killed, false);
  }
});

test('the output so far is kept when the time is up', async () => {
  const { box } = setup({ cmd: () => sleep(120).then(() => ({ stdout: 'partial\n', stderr: 'setsid: child 5 did not exit normally\n', code: null })) });
  const r = await box.exec(NAME, ['x'], { timeoutMs: 50 });
  assert.strictEqual(r.stdout, 'partial\n');
  assert.strictEqual(r.stderr, '');
  assert.strictEqual(r.timedOut, true);
});

test('overflow: killed in the box, flags set, code null', async () => {
  const { box, calls } = setup({ cmd: () => Promise.resolve({ stdout: 'abc', stderr: '', code: null, overflow: true }) });
  const r = await box.exec(NAME, ['yes'], { timeoutMs: 5000 });
  assert.deepStrictEqual([r.overflow, r.killed, r.code, r.timedOut], [true, true, null, undefined]);
  assert.strictEqual(r.stdout, 'abc');
  assert.strictEqual(calls.filter(isKill).length, 1);
});

test('input goes to the command, not to the kill; a normal result is unchanged', async () => {
  const { box, calls } = setup({ cmd: () => never() });
  await box.exec(NAME, ['cat'], { input: 'secret', timeoutMs: 50 });
  assert.strictEqual(calls.find(isCmd).opts.input, 'secret');
  assert.strictEqual(calls.find(isKill).opts.input, undefined);
  const n = setup({ cmd: () => Promise.resolve({ stdout: 'o', stderr: 'e', code: 3 }) });
  assert.deepStrictEqual(await n.box.exec(NAME, ['x']), { stdout: 'o', stderr: 'e', code: 3 });
  assert.strictEqual(n.calls.filter(isKill).length, 0);
  const z = setup({ cmd: () => Promise.resolve({ stdout: 'o', stderr: '' }) });
  assert.strictEqual((await z.box.exec(NAME, ['x'])).code, 0);
});

test('a run that rejects makes exec throw, as before', async () => {
  const { box } = setup({ cmd: () => Promise.reject(new Error('boom')) });
  await assert.rejects(box.exec(NAME, ['x']), /boom/);
});

// ── the tools ──
const toolsFor = (result) => {
  const tools = work.workTools({ name: NAME, box: { exec: async () => result }, access: () => ({ ok: true }) });
  return Object.fromEntries(tools.map((t) => [t.name, t.handler]));
};

test('exit code 3 without output shows exactly [exit code 3]', async () => {
  assert.strictEqual(await toolsFor({ stdout: '', stderr: '', code: 3 }).link_bash({ command: 'exit 3' }), '[exit code 3]');
});

test('link_bash text on timeout: with and without output, never "(no output)" with the note', async () => {
  const note = '[timed out after 2000 ms; the command and its children were killed]';
  assert.strictEqual(await toolsFor({ stdout: 'partial\n', stderr: '', code: null, timedOut: true, killed: true, timeoutMs: 2000 }).link_bash({ command: 'x', timeoutSec: 2 }), `partial\n\n${note}`);
  assert.strictEqual(await toolsFor({ stdout: '', stderr: '', code: null, timedOut: true, killed: true, timeoutMs: 2000 }).link_bash({ command: 'x', timeoutSec: 2 }), note);
  const un = await toolsFor({ stdout: '', stderr: '', code: null, timedOut: true, killed: false, timeoutMs: 2000 }).link_bash({ command: 'x' });
  assert.match(un, /^\[timed out after 2000 ms; the box did not confirm/);
  assert.ok(!/exit code|no output/.test(un));
});

test('link_bash overflow with stdout longer than the cap: the note is still the last line', async () => {
  const out = await toolsFor({ stdout: 'x'.repeat(work.OUT_MAX + 500), stderr: 'y'.repeat(100), code: null, overflow: true, killed: true }).link_bash({ command: 'yes' });
  const lines = out.split('\n');
  assert.match(lines.at(-1), /^\[stopped: more than 4 MB of output; the command and its children were killed\. Send long output to a file/);
  assert.ok(out.includes('(output cut at'));
  assert.ok(!out.includes('exit code'));
});

test('link_glob on timeout or overflow is not a plain list', async () => {
  for (const r of [{ stdout: './a.md\n./b.md\n', stderr: '', code: null, timedOut: true, killed: true, timeoutMs: 120000 }, { stdout: './a.md\n', stderr: '', code: null, overflow: true, killed: true }]) {
    const out = await toolsFor(r).link_glob({ pattern: '**/*.md' });
    assert.match(out.split('\n').at(-1), /^\[(timed out|stopped)/);
  }
  const cut = await toolsFor({ stdout: './a.md\n./b.txt\n./half.md', stderr: '', code: null, overflow: true, killed: true }).link_glob({ pattern: '*.md' });
  assert.match(cut, /^\/work\/a\.md\n\[stopped[^\n]*$/, 'only matches, in the usual form, without the cut-off last line');
  assert.strictEqual(await toolsFor({ stdout: './a.md\n', stderr: '', code: 0 }).link_glob({ pattern: '*.md' }), '/work/a.md');
});

test('link_read and link_edit treat an ended command as a failure', async () => {
  const r = { stdout: 'half', stderr: '', code: null, overflow: true, killed: true };
  const t = toolsFor(r);
  assert.match(await t.link_read({ path: 'a.txt' }), /^half\n\[stopped/);
  assert.match(await t.link_edit({ path: 'a.txt', old: 'h', new: 'j' }), /\[stopped/);
});

// ── the real wrapper on this host (no Docker) ──
const hasSetsid = spawnSync('setsid', ['--version']).status === 0;
const alive = (pid) => { try { process.kill(pid, 0); } catch { return false; } try { return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; } };

// runs the args after the box name the way `docker exec` would, and the kill script with bash, as one local "box"
function localExec(argv, { input, timeoutMs }) {
  const calls = [];
  const run = (args, opts) => new Promise((resolve) => {
    calls.push(args);
    const rest = isKill({ args }) ? ['bash', '-c', args[6]] : args.slice(args.indexOf(NAME) + 1);
    const child = spawn(rest[0], rest.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {}); child.stdin.end(!isKill({ args }) && opts.input != null ? opts.input : undefined);
    child.on('close', (code) => resolve({ stdout: out, stderr: err, code }));
  });
  const box = createLinkBox({ run, hubHome: fs.mkdtempSync(path.join(os.tmpdir(), 'lbt-')), installTag: INST, timeoutGraceMs: 3000 });
  return box.exec(NAME, argv, { input, timeoutMs }).then((r) => ({ r, calls }));
}

test('real wrapper: echo partial; sleep 30 with a 700 ms limit', { skip: !hasSetsid && 'setsid is missing' }, async () => {
  const marker = `hubtest-${process.pid}-${Date.now()}`;
  const { r } = await localExec(['sh', '-c', `echo partial; exec sleep 30.${marker.length}`], { timeoutMs: 700 });
  assert.match(r.stdout, /partial/);
  assert.strictEqual(r.timedOut, true);
  assert.strictEqual(r.killed, true);
  await sleep(300);
  const ps = spawnSync('pgrep', ['-f', 'sleep 30.' + marker.length]).stdout.toString().trim().split('\n').filter(Boolean);
  assert.deepStrictEqual(ps.filter((p) => alive(Number(p))), [], 'the sleep is gone');
});

test('real wrapper: stdin input reaches cat; the exit code comes back', { skip: !hasSetsid && 'setsid is missing' }, async () => {
  const { r } = await localExec(['cat'], { input: 'hello box', timeoutMs: 5000 });
  assert.deepStrictEqual(r, { stdout: 'hello box', stderr: '', code: 0 });
  const e = await localExec(['sh', '-c', 'exit 3'], { timeoutMs: 5000 });
  assert.strictEqual(e.r.code, 3);
});
