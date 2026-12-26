'use strict';
// Bash timeout handling in lib/hub-tools: values local models pass (seconds) become milliseconds before they
// reach sandbox.exec, and a box that ran out of time (timedOut) is reported as an error that says whether the
// command was actually stopped. Only a fake sandbox is used here: no container is started.
const { test } = require('node:test');
const assert = require('node:assert');
const { createHubTools } = require('../lib/hub-tools');

/** Tools with a fake box whose exec answers with a fixed result. */
function toolsWith(result) {
  return createHubTools({ cwd: '/tmp', sandbox: { mounts: ['/tmp'], exec: async () => result }, log: () => {} });
}

test('Bash timeout: seconds are read as seconds, clamped to 1 s - 10 min, bad values fall back to 120000', async (t) => {
  const cases = [
    [150, 150000], [1500, 1500], [undefined, 120000], [9999999, 600000], [999, 600000],
    [1, 1000], ['150', 150000], [0, 120000], [-5, 120000], ['abc', 120000],
  ];
  for (const [timeout, expected] of cases) {
    await t.test(`timeout ${JSON.stringify(timeout)} -> ${expected} ms`, async () => {
      const seen = [];
      const box = { mounts: ['/tmp'], exec: async (cmd, o) => { seen.push(o); return { stdout: 'ok', stderr: '', code: 0 }; } };
      const tools = createHubTools({ cwd: '/tmp', sandbox: box, log: () => {} });
      const args = { command: 'echo ok' };
      if (timeout !== undefined) args.timeout = timeout;
      const r = await tools.call('Bash', args);
      assert.strictEqual(r.text, 'ok');
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].timeoutMs, expected);
    });
  }
});

test('sandbox timed out with output: the error shows the output so far and says the command was killed', async (t) => {
  const tools = toolsWith({ stdout: 'so far\n', stderr: '', code: null, timedOut: true, killed: true });
  const r = await tools.call('Bash', { command: 'sleep 99', timeout: 1500 });
  assert.strictEqual(r.text, 'Error (exit ?): so far\n[timed out after 1500 ms; the command and its children were killed]');
});

test('sandbox timed out with stderr: stdout, the stderr part and the timeout note, in that order', async (t) => {
  const tools = toolsWith({ stdout: 'part', stderr: 'why', code: null, timedOut: true, killed: true });
  const r = await tools.call('Bash', { command: 'noisy', timeout: 2 });
  assert.strictEqual(r.text, 'Error (exit ?): part\n[stderr]\nwhy\n[timed out after 2000 ms; the command and its children were killed]');
});

test('sandbox timed out with no output: a timed out error, never "(no output)"', async (t) => {
  const tools = toolsWith({ stdout: '', stderr: '', code: null, timedOut: true, killed: true });
  const r = await tools.call('Bash', { command: 'sleep 99', timeout: 30 });
  assert.match(r.text, /timed out after 30000 ms/);
  assert.ok(!r.text.includes('(no output)'), r.text);
});

test('sandbox timed out but did not confirm the kill: says it may still be running, not that it was killed', async (t) => {
  const tools = toolsWith({ stdout: 'so far', stderr: '', code: null, timedOut: true, killed: false });
  const r = await tools.call('Bash', { command: 'sleep 99', timeout: 1500 });
  assert.match(r.text, /may still be running/);
  assert.ok(!r.text.includes('were killed'), r.text);
});

test('sandbox output overflow: the note ends the text and the cut output is far shorter than the 1 MB stdout', async (t) => {
  const tools = toolsWith({ stdout: 'x'.repeat(1000000), stderr: '', code: null, overflow: true, killed: true });
  const r = await tools.call('Bash', { command: 'cat big', timeout: 1500 });
  assert.ok(r.text.endsWith('[stopped: more than 1 MB of output; the command and its children were killed. Send long output to a file and read the part you need]'), r.text.slice(-160));
  assert.ok(r.text.length < 1000000, `text is ${r.text.length} characters, expected far below 1,000,000`);
});

test('sandbox output overflow without a confirmed kill: says the command may still be running', async (t) => {
  const tools = toolsWith({ stdout: 'so far', stderr: '', code: null, overflow: true, killed: false });
  const r = await tools.call('Bash', { command: 'cat big', timeout: 1500 });
  assert.match(r.text, /may still be running/);
  assert.ok(!r.text.includes('were killed'), r.text);
});

test('sandbox results without timedOut are unchanged', async (t) => {
  await t.test('code 3 with empty stdout and stderr: exactly the exit code note', async () => {
    const tools = toolsWith({ stdout: '', stderr: '', code: 3 });
    assert.strictEqual((await tools.call('Bash', { command: 'false' })).text, '[exit code 3]');
  });
  await t.test('normal result', async () => {
    const tools = toolsWith({ stdout: 'fine\n', stderr: '', code: 0 });
    assert.strictEqual((await tools.call('Bash', { command: 'echo fine' })).text, 'fine');
  });
  await t.test('exit code 3', async () => {
    const tools = toolsWith({ stdout: '', stderr: 'oops', code: 3 });
    assert.strictEqual((await tools.call('Bash', { command: 'false' })).text, '[stderr]\noops\n[exit code 3]');
  });
  await t.test('empty result', async () => {
    const tools = toolsWith({ stdout: '', stderr: '', code: 0 });
    assert.strictEqual((await tools.call('Bash', { command: 'true' })).text, '(no output)');
  });
});
