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

test('run.js lock: a live lock makes a local trial wait, then it runs once the lock is gone, and releases', async (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  // a live holder: this very test process
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: Date.now() }));
  const env = { HOME: home, MODEL_TRIAL_STUB: '1', MODEL_TRIAL_POLL_MS: '50', MODEL_TRIAL_WAIT_MS: '10000' };
  const p = runJs(['--models', 'local/m', '--only', 'json-schema'], env, t);
  await new Promise((r) => setTimeout(r, 400));
  fs.unlinkSync(lock);
  const r = await p;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Another trial of a local model is running; this one waits\./);
  assert.match(r.out, /RESULTS: /);
  assert.ok(!fs.existsSync(lock), 'lock released');
});

test('run.js lock: gives up after the wait limit (exit 1) and leaves the other lock alone', async (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: Date.now() }));
  const r = await runJs(['--models', 'ollama/m', '--only', 'json-schema'], { HOME: home, MODEL_TRIAL_STUB: '1', MODEL_TRIAL_POLL_MS: '30', MODEL_TRIAL_WAIT_MS: '150' }, t);
  assert.equal(r.code, 1);
  assert.match(r.err, /Gave up waiting/);
  assert.ok(fs.existsSync(lock));
});

test('run.js lock: only a dead pid is taken over; a live pid keeps the lock however old', async (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  const env = { HOME: home, MODEL_TRIAL_STUB: '1', MODEL_TRIAL_POLL_MS: '50', MODEL_TRIAL_WAIT_MS: '2000' };
  // dead pid
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, start: Date.now() }));
  let r = await runJs(['--models', 'lmstudio/m', '--only', 'json-schema'], env, t);
  assert.equal(r.code, 0, r.err); assert.ok(!/waits/.test(r.out)); assert.ok(!fs.existsSync(lock));
  // live pid, 4 hours old: NOT taken over
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: Date.now() - 4 * 3600 * 1000 }));
  r = await runJs(['--models', 'ninfer/m', '--only', 'json-schema'], { ...env, MODEL_TRIAL_WAIT_MS: '150', MODEL_TRIAL_POLL_MS: '30' }, t);
  assert.equal(r.code, 1); assert.match(r.err, /Gave up waiting/); assert.match(r.out, /waits/);
  assert.ok(fs.existsSync(lock));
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

test('run.js: hosted-only models take no lock', async (t) => {
  const home = tmp(t);
  fs.writeFileSync(path.join(home, 'gpu.lock'), JSON.stringify({ pid: process.pid, start: Date.now() }));
  const r = await runJs(['--models', 'openai/a', '--only', 'json-schema'], { HOME: home, MODEL_TRIAL_STUB: '1' }, t);
  assert.equal(r.code, 0, r.err); assert.ok(!/waits/.test(r.out));
  assert.ok(fs.existsSync(path.join(home, 'gpu.lock')));
});

// ---- lock: atomic create with content, junk handling, takeover ----
const RUNMOD = require('../modules/model-trial/run.js');
test('lock: two contenders: the first holds with full JSON content (even paused right after link), the second waits', (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  const realLink = fs.linkSync;
  let seenAfterLink = null;
  let second = 'unset';
  fs.linkSync = (a, b) => {
    realLink(a, b);                       // paused right after the link: the temp name still exists
    seenAfterLink = fs.readFileSync(lock, 'utf8');
    second = RUNMOD.tryLock(lock);        // the second contender looks now
  };
  let first;
  try { first = RUNMOD.tryLock(lock); } finally { fs.linkSync = realLink; }
  assert.strictEqual(typeof first, 'function');
  const info = JSON.parse(seenAfterLink);
  assert.strictEqual(info.pid, process.pid); assert.ok(Number.isFinite(info.start));
  assert.strictEqual(second, null, 'the second sees the full JSON of a live pid and waits');
  assert.deepStrictEqual(fs.readdirSync(home), ['gpu.lock'], 'no temp file left behind');
  first();
  assert.ok(!fs.existsSync(lock));
});
test('lock: an empty or unparseable lock file younger than a minute is HELD; an old one is stale', (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  fs.writeFileSync(lock, '');
  assert.strictEqual(RUNMOD.lockIsStale(lock), false);
  assert.strictEqual(RUNMOD.tryLock(lock), null);
  fs.writeFileSync(lock, '{"pid":');
  assert.strictEqual(RUNMOD.tryLock(lock), null);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(RUNMOD.lockIsStale(lock), true);
  const rel = RUNMOD.tryLock(lock);
  assert.strictEqual(typeof rel, 'function'); rel();
});
test('lock: a dead-pid lock is taken over; a live pid is not', (t) => {
  const home = tmp(t);
  const lock = path.join(home, 'gpu.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, start: 1 }));
  const rel = RUNMOD.tryLock(lock);
  assert.strictEqual(typeof rel, 'function');
  assert.strictEqual(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
  assert.deepStrictEqual(fs.readdirSync(home), ['gpu.lock']);
  assert.strictEqual(RUNMOD.tryLock(lock), null);
  rel();
});
