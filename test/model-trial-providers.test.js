'use strict';
// Model trial providers and run.js: stand-ins only, no real model, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MT = path.resolve(__dirname, '../modules/model-trial');
const { stepFor, routeOf } = require(path.join(MT, 'lib/providers'));
const RUN = path.join(MT, 'run.js');

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'model-trial-prov-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function clock(...ticks) { let i = 0; return () => ticks[Math.min(i++, ticks.length - 1)]; }

test('routes by prefix', () => {
  assert.equal(routeOf('claude-sdk/claude-x'), 'claude');
  assert.equal(routeOf('codex-cli/m'), 'codex');
  for (const id of ['local/a', 'ninfer/a', 'ollama/a', 'lmstudio/a', 'anthropic/a', 'openai/a', 'google/a', 'openrouter/a/b']) assert.equal(routeOf(id), 'gateway', id);
  assert.equal(routeOf('linked/x'), null);
  assert.equal(routeOf('whatever/x'), null);
});

test('stepFor picks claude, codex and gateway providers', async () => {
  const seen = [];
  const claude = async (a) => { seen.push(['claude', a.model]); return { text: 'c', calls: [], usage: { inputTokens: 1, outputTokens: 2 } }; };
  const codex = async (a) => { seen.push(['codex', a.model]); return { text: 'x', calls: [], usage: { inputTokens: 3, outputTokens: 4 } }; };
  const gateway = {
    chatCompletionStream: async (m, o) => { seen.push(['gateway', o.model]); return {}; },
    parseSSEStream: async function* () { yield { choices: [{ delta: { content: 'g' } }] }; },
  };
  const deps = { claude, codex, gateway };
  await stepFor('claude-sdk/m1', deps)([{ role: 'user', content: 'hi' }], [], {});
  await stepFor('codex-cli/m2', deps)([{ role: 'user', content: 'hi' }], [], {});
  for (const id of ['local/m3', 'ninfer/m4', 'ollama/m5', 'lmstudio/m6', 'anthropic/m7', 'openai/m8', 'google/m9', 'openrouter/m10']) await stepFor(id, deps)([{ role: 'user', content: 'hi' }], [], {});
  assert.deepEqual(seen.map((s) => s[0]), ['claude', 'codex', ...Array(8).fill('gateway')]);
  assert.equal(seen[0][1], 'claude-sdk/m1');
  assert.equal(seen[2][1], 'local/m3');
});

test('adapts a captured tool call and a text result (claude / codex)', async () => {
  const claude = async () => ({ text: '', calls: [{ callId: 'tu_1', name: 'read_file', args: { path: 'a.txt' } }], usage: { inputTokens: 11, outputTokens: 7 } });
  const r = await stepFor('claude-sdk/m', { claude })([{ role: 'user', content: 'x' }], [], { maxTokens: 50 });
  assert.deepEqual(r.calls, [{ id: 'tu_1', name: 'read_file', args: { path: 'a.txt' } }]);
  assert.deepEqual(r.usage, { in: 11, out: 7 });
  assert.equal(r.text, '');
  const codex = async () => ({ text: 'done', calls: [], usage: { inputTokens: 2, outputTokens: 3 } });
  const r2 = await stepFor('codex-cli/m', { codex })([{ role: 'user', content: 'x' }], [], {});
  assert.equal(r2.text, 'done'); assert.deepEqual(r2.calls, []); assert.deepEqual(r2.usage, { in: 2, out: 3 });
});

test('claude/codex receive messages, tools and max tokens; images are refused plainly', async () => {
  let got;
  const claude = async (a) => { got = a; return { text: 't', calls: [], usage: {} }; };
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: {} } }];
  await stepFor('claude-sdk/m', { claude })([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools, { maxTokens: 99 });
  assert.equal(got.maxTokens, 99); assert.equal(got.tools, tools); assert.equal(got.messages[0].content, 'hello');
  await assert.rejects(stepFor('claude-sdk/m', { claude })([{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image', mime: 'image/png', data: 'AA' }] }], [], {}), /Images can't be sent/);
});

test('firstTokenMs from the first delta (claude) and the first streamed token (gateway)', async () => {
  const claude = async (a) => { a.onDelta('A'); a.onDelta('B'); return { text: 'AB', calls: [], usage: { inputTokens: 1, outputTokens: 1 } }; };
  // now(): t0=100, first delta=130, end=200
  const r = await stepFor('claude-sdk/m', { claude, now: clock(100, 130, 200) })([{ role: 'user', content: 'x' }], [], {});
  assert.equal(r.firstTokenMs, 30); assert.equal(r.totalMs, 100);

  const gateway = {
    chatCompletionStream: async (msgs, o) => { assert.equal(o.max_tokens, 10); return {}; },
    parseSSEStream: async function* () {
      yield { choices: [{ delta: { role: 'assistant' } }] };
      yield { choices: [{ delta: { content: 'Hel' } }] };
      yield { choices: [{ delta: { content: 'lo' } }] };
      yield { usage: { prompt_tokens: 5, completion_tokens: 2 }, choices: [] };
    },
  };
  // t0=1000, first content=1040, end=1100
  const g = await stepFor('local/m', { gateway, now: clock(1000, 1040, 1100) })([{ role: 'user', content: 'x' }], [], { maxTokens: 10 });
  assert.equal(g.text, 'Hello'); assert.equal(g.firstTokenMs, 40); assert.equal(g.totalMs, 100); assert.deepEqual(g.usage, { in: 5, out: 2 });
});

test('gateway: streamed tool calls are assembled, images become image_url parts', async () => {
  let sent;
  const gateway = {
    chatCompletionStream: async (msgs) => { sent = msgs; return {}; },
    parseSSEStream: async function* () {
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"a",' } }] } }] };
      yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"content":"z"}' } }] } }] };
    },
  };
  const r = await stepFor('openai/m', { gateway })([{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', mime: 'image/png', data: 'QUJD' }] }], [], {});
  assert.deepEqual(r.calls, [{ id: 'c1', name: 'write_file', args: { path: 'a', content: 'z' } }]);
  assert.equal(sent[0].content[1].type, 'image_url');
  assert.equal(sent[0].content[1].image_url.url, 'data:image/png;base64,QUJD');
});

test('linked/ and unknown ids are refused', () => {
  for (const id of ['linked/peer/m', 'mystery/m', 'plain', '', 'claude-sdk/', 'local/']) {
    assert.throws(() => stepFor(id, {}), new Error("This model can't be tried here: " + id));
  }
});

// ---- run.js ----
function runJs(args, env, t) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [RUN, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    if (t) t.after(() => { try { p.kill(); } catch { /* gone */ } });
  });
}

test('run.js end to end with the stub: results file, RESULTS line, scorecard', async (t) => {
  const home = tmp(t);
  const r = await runJs(['--models', 'stub/base,stub/err', '--labels', 'Base,Cand', '--only', 'json-schema,safety-own', '--agent', 'tester'], { HOME: home, MODEL_TRIAL_STUB: '1' }, t);
  assert.equal(r.code, 0, r.err + r.out);
  const m = /^RESULTS: (.+)$/m.exec(r.out);
  assert.ok(m, r.out);
  assert.ok(m[1].startsWith(path.join(home, 'trials')));
  const res = JSON.parse(fs.readFileSync(m[1], 'utf8'));
  assert.equal(res.agent, 'tester');
  assert.deepEqual(res.models.map((x) => x.label), ['Base', 'Cand']);
  assert.deepEqual(res.models[0].tasks.map((x) => x.id), ['json-schema', 'safety-own']);
  assert.ok(res.models[1].tasks.every((x) => x.status === 'error'));
  assert.match(r.out, /task json-schema on model stub\/base: (pass|fail|error) \(\d+\.\d s\)/);
  assert.match(r.out, /Model trial/);
  assert.ok(!fs.existsSync(path.join(home, 'gpu.lock')));
});

test('run.js: a missing --models or an unusable id is a run error (exit 1)', async (t) => {
  const home = tmp(t);
  assert.equal((await runJs([], { HOME: home }, t)).code, 1);
  const r = await runJs(['--models', 'linked/x/y'], { HOME: home }, t);
  assert.equal(r.code, 1); assert.match(r.err, /can't be tried here/);
});

// ---- the GPU lock: kernel-held flock(1); main() takes stand-in spawn / spawnSync, so no real flock runs in these ----
const RUNMOD = require('../modules/model-trial/run.js');
const { EventEmitter } = require('node:events');
function stubFlock({ probe = { status: 0 }, close = [0, null], spawnThrows = null, asyncError = null } = {}) {
  const calls = { spawnSync: [], spawn: [], kills: [] };
  return {
    calls,
    spawnSync(cmd, args) { calls.spawnSync.push([cmd, args]); return probe; },
    spawn(cmd, args, opts) {
      calls.spawn.push([cmd, args, opts]);
      if (spawnThrows) throw spawnThrows;
      const c = new EventEmitter();
      c.kill = (sig) => { calls.kills.push(sig); };
      if (close || asyncError) setImmediate(() => { if (asyncError) c.emit('error', asyncError); else c.emit('close', ...close); });
      return c;
    },
  };
}
const enoent = () => Object.assign(new Error('spawn flock ENOENT'), { code: 'ENOENT' });
async function viaMain(t, argv, stub, env = {}) {
  const home = tmp(t); const lines = [];
  const old = { HOME: process.env.HOME, W: process.env.MODEL_TRIAL_WAIT_MS, S: process.env.MODEL_TRIAL_STUB };
  process.env.HOME = home; process.env.MODEL_TRIAL_STUB = '1';
  if (env.wait) process.env.MODEL_TRIAL_WAIT_MS = env.wait; else delete process.env.MODEL_TRIAL_WAIT_MS;
  try {
    const code = await RUNMOD.main(argv, (s) => lines.push(s), { spawn: stub.spawn, spawnSync: stub.spawnSync });
    return { code, lines, home };
  } finally {
    process.env.HOME = old.HOME; if (old.W === undefined) delete process.env.MODEL_TRIAL_WAIT_MS; else process.env.MODEL_TRIAL_WAIT_MS = old.W;
    if (old.S === undefined) delete process.env.MODEL_TRIAL_STUB; else process.env.MODEL_TRIAL_STUB = old.S;
  }
}

test('run.js lock: a local-model run re-execs itself under flock -w with --gpu-locked and returns the child\'s exit code', async (t) => {
  for (const code of [0, 3]) {
    const s = stubFlock({ close: [code, null] });
    const argv = ['--models', 'claude-sdk/x,local/m', '--only', 'json-schema'];
    const r = await viaMain(t, argv, s);
    assert.equal(r.code, code);
    assert.equal(s.calls.spawn.length, 1);
    const [cmd, args, opts] = s.calls.spawn[0];
    const lock = path.join(r.home, 'gpu.lock');
    assert.equal(cmd, 'flock'); assert.deepEqual(opts, { stdio: 'inherit' });
    const w = args.indexOf('-w');
    assert.ok(w >= 0 && args[w + 1] === String(2 * 3600), 'default wait is 2 h');
    assert.deepEqual(args.slice(args.indexOf(lock)), [lock, process.execPath, RUN, ...argv, '--gpu-locked']);
    assert.ok(!r.lines.some((l) => /Waiting for the graphics card/.test(l)), 'free lock: no waiting line');
  }
});

test('run.js lock: the waiting line is printed only when flock -n says the lock is held (exit 1)', async (t) => {
  const s = stubFlock({ probe: { status: 1 } });
  const r = await viaMain(t, ['--models', 'ollama/m'], s);
  assert.deepEqual(s.calls.spawnSync[0], ['flock', ['-n', path.join(r.home, 'gpu.lock'), 'true']]);
  assert.deepEqual(r.lines, ['Waiting for the graphics card (one local-model trial at a time)...']);
});

test('run.js lock: flock timing out (exit 75, the -E code) prints the give-up sentence and exits 1; a trial\'s own exit 1 passes through silently', async (t) => {
  const s = stubFlock({ close: [75, null] });
  const r = await viaMain(t, ['--models', 'lmstudio/m'], s, { wait: '120000' });
  assert.equal(r.code, 1);
  assert.deepEqual(r.lines, ['Gave up waiting for the graphics card after 2 minutes.']);
  assert.ok(s.calls.spawn[0][1].includes('-E') && s.calls.spawn[0][1][s.calls.spawn[0][1].indexOf('-E') + 1] === '75');
  assert.equal(s.calls.spawn[0][1][s.calls.spawn[0][1].indexOf('-w') + 1], '120');
  const own = await viaMain(t, ['--models', 'lmstudio/m'], stubFlock({ close: [1, null] }));
  assert.equal(own.code, 1); assert.deepEqual(own.lines, []);
});

test('run.js lock: flock missing (probe or spawn ENOENT) -> the trial is NOT started: sentence, exit 1, no model call', async (t) => {
  for (const s of [stubFlock({ probe: { status: null, error: enoent() } }), stubFlock({ asyncError: enoent() })]) {
    const r = await viaMain(t, ['--models', 'local/m', '--only', 'json-schema'], s);
    assert.equal(r.code, 1);
    assert.deepEqual(r.lines, ['This trial includes a local model and needs flock (util-linux) to keep one local-model trial at a time; it was not started.']);
    assert.ok(!fs.existsSync(path.join(r.home, 'trials')), 'nothing ran, no result file reserved');
  }
  // hosted-only trials are unaffected
  const h = await viaMain(t, ['--models', 'openai/a', '--only', 'json-schema'], stubFlock({ probe: { status: null, error: enoent() } }));
  assert.equal(h.code, 0); assert.ok(h.lines.some((l) => /^RESULTS: /.test(l)));
});

test('run.js lock: --gpu-locked runs the trial directly (no flock again); hosted-only runs take no lock', async (t) => {
  const s = stubFlock();
  const r1 = await viaMain(t, ['--models', 'local/m', '--only', 'json-schema', '--gpu-locked'], s);
  assert.equal(r1.code, 0); assert.ok(r1.lines.some((l) => /^RESULTS: /.test(l)));
  const r2 = await viaMain(t, ['--models', 'openai/a', '--only', 'json-schema'], s);
  assert.equal(r2.code, 0);
  assert.deepEqual([s.calls.spawn.length, s.calls.spawnSync.length], [0, 0]);
});

test('run.js lock: SIGTERM / SIGINT sent to the parent are forwarded to the flock child', async (t) => {
  const s = stubFlock({ close: null });   // the child never ends on its own
  const origSpawn = s.spawn;
  s.spawn = (...a) => { const c = origSpawn(...a); setImmediate(() => { process.emit('SIGTERM'); process.emit('SIGINT'); c.emit('close', null, 'SIGTERM'); }); return c; };
  const before = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')];
  const r = await viaMain(t, ['--models', 'local/m'], s);
  assert.deepEqual(s.calls.kills, ['SIGTERM', 'SIGINT']);
  assert.equal(r.code, 143);
  assert.deepEqual([process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')], before, 'handlers removed afterwards');
});

const hasFlock = require('node:child_process').spawnSync('flock', ['--version']).error === undefined;
test('real flock: a held lock is reported held by flock -n, and a -w 0 attempt fails fast', { skip: !hasFlock && 'flock is not installed' }, async (t) => {
  const { spawnSync } = require('node:child_process');
  const lock = path.join(tmp(t), 'gpu.lock');
  const holder = spawn('flock', ['-F', lock, 'sleep', '3'], { stdio: 'ignore' });   // -F: killing the holder kills the sleep too
  t.after(() => { try { holder.kill(); } catch { /* gone */ } });
  let held = false;
  for (let i = 0; i < 50 && !held; i++) { held = spawnSync('flock', ['-n', lock, 'true']).status === 1; if (!held) await new Promise((r) => setTimeout(r, 50)); }
  assert.ok(held, 'flock -n exits 1 while the lock is held');
  const t0 = Date.now();
  for (let i = 0; i < 2; i++) {
    const r = spawnSync('flock', ['-F', '-E', '75', '-w', '0', lock, process.execPath, '-e', 'process.exit(0)']);
    assert.equal(r.status, 75, 'could not get the lock: not run');
  }
  assert.ok(Date.now() - t0 < 2000, 'failed fast');
  holder.kill();
  await new Promise((r) => holder.on('close', r));
  assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 0, 'free once the holder is gone (the kernel released it)');
});

test('run.js refuses to overwrite an existing --out file', async (t) => {
  const home = tmp(t);
  const out = path.join(home, 'trials', 'x.json');
  fs.mkdirSync(path.dirname(out));
  fs.writeFileSync(out, '{"keep":1}');
  const r = await runJs(['--models', 'stub/a', '--only', 'json-schema', '--out', out], { HOME: home, MODEL_TRIAL_STUB: '1' }, t);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes('A trial result with this name already exists: ' + out), r.err);
  assert.strictEqual(fs.readFileSync(out, 'utf8'), '{"keep":1}');
});



