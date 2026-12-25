'use strict';

/**
 * Tests for lib/gpu-cards.js and lib/on-card.sh. nvidia-smi is never the real one:
 * the JavaScript tests inject a stand-in run(), the shell tests put a fake script first on PATH.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { createGpuCards, isUuid, labelOf } = require('../lib/gpu-cards.js');

const ON_CARD = path.join(__dirname, '..', 'lib', 'on-card.sh');
const CARD_A = 'GPU-11111111-2222-3333-4444-555555555555';
const CARD_B = 'GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CARD_C = 'GPU-99999999-8888-7777-6666-555555555555';
const TWO_CARDS = [
  '0, GPU-11111111-2222-3333-4444-555555555555, NVIDIA GeForce RTX 4090, 24576, 20000',
  '1, GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee, NVIDIA GeForce RTX 4090, 24576, 1234'
].join('\n') + '\n';

/** A clock the test moves by hand. */
function fakeClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, get t() { return t; } };
}

/** run() that answers from a queue of { code, stdout }, or 'TIMEOUT'/'ENOENT' forever. */
function scripted(responses, chipAnswer = { code: 0, stdout: '' }) {
  const calls = [];
  const chipCalls = [];   // the chip query (compute_cap) every list also makes: counted apart, so `calls` stays the list and the targeted questions
  const queue = responses.slice();
  const run = (args) => {
    if (String(args[0]).startsWith('--query-gpu=uuid,compute_cap')) {
      chipCalls.push(args);
      return chipAnswer instanceof Error ? Promise.reject(chipAnswer) : Promise.resolve(chipAnswer);
    }
    calls.push(args);
    const next = queue.length > 0 ? queue.shift() : { code: 0, stdout: '' };
    if (next instanceof Promise) return next;
    return Promise.resolve(next);
  };
  return { run, calls, chipCalls };
}

test('isUuid recognises card ids only', () => {
  assert.strictEqual(isUuid(CARD_A), true);
  assert.strictEqual(isUuid(CARD_A.toUpperCase()), true);
  assert.strictEqual(isUuid('GPU-11111111-2222-3333-4444-55555555555'), false);
  assert.strictEqual(isUuid('GPU-1111111Z-2222-3333-4444-555555555555'), false);
  assert.strictEqual(isUuid('0'), false);
  assert.strictEqual(isUuid(null), false);
  assert.strictEqual(isUuid(undefined), false);
});

test('list parses cards, skips bad lines, fills freeMb or null', async () => {
  const out = [
    '0, GPU-11111111-2222-3333-4444-555555555555, NVIDIA GeForce RTX 4090, 24576, 20000',
    'Not a card line',
    '2, GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee, Tesla T4, 15360, [Not Supported]',
    '',
    '3, GPU-12345678-9abc-def0-1234-56789abcdef0, NVIDIA A100 80GB, 81920, 0'
  ].join('\n') + '\n';
  const { run, calls } = scripted([{ code: 0, stdout: out }]);
  const cards = createGpuCards({ run });
  const res = await cards.list();
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls, [['--query-gpu=index,uuid,name,memory.total,memory.free', '--format=csv,noheader,nounits']]);
  assert.strictEqual(res.cards.length, 3);
  assert.deepStrictEqual(res.cards[0], {
    uuid: CARD_A, index: 0, name: 'NVIDIA GeForce RTX 4090',
    memoryMb: 24576, freeMb: 20000, label: 'GeForce RTX 4090, 24 GB', chip: null
  });
  assert.strictEqual(res.cards[1].freeMb, null);
  assert.strictEqual(res.cards[2].index, 3);
  assert.strictEqual(res.cards[2].memoryMb, 81920);
});

test('labelOf names a card, and tells two equal cards apart by their ids', () => {
  const one = { uuid: CARD_A, name: 'NVIDIA GeForce RTX 4090', memoryMb: 24576 };
  assert.strictEqual(labelOf(one, [one]), 'GeForce RTX 4090, 24 GB');
  const twin = { uuid: CARD_B, name: 'NVIDIA GeForce RTX 4090', memoryMb: 24576 };
  assert.strictEqual(labelOf(one, [one, twin]), 'GeForce RTX 4090, 24 GB (card …5555)');
  assert.strictEqual(labelOf(twin, [one, twin]), 'GeForce RTX 4090, 24 GB (card …eeee)');
  const other = { uuid: CARD_C, name: 'NVIDIA GeForce RTX 4090 Ti', memoryMb: 24576 };
  assert.strictEqual(labelOf(other, [one, twin, other]), 'GeForce RTX 4090 Ti, 24 GB');
});

test('list on macOS says there are no cards without running anything', async () => {
  const { run, calls } = scripted([]);
  const res = await createGpuCards({ run, platform: 'darwin' }).list();
  assert.deepStrictEqual(res, { ok: true, cards: [], installed: false }, 'a Mac: nvidia-smi is not on it');
  assert.deepStrictEqual(calls, []);
});

test('list when nvidia-smi is not installed', async () => {
  const { run, calls } = scripted([{ code: 'ENOENT', stdout: '' }]);
  const res = await createGpuCards({ run }).list();
  assert.deepStrictEqual(res, { ok: false, cards: [], installed: false });
  assert.strictEqual(calls.length, 1);
});

test('list keeps good lines from a failed run, and caches it for 10 s (a failed list is kept on purpose)', async () => {
  const clock = fakeClock();
  const { run, calls } = scripted([
    { code: 15, stdout: TWO_CARDS },
    { code: 15, stdout: TWO_CARDS }
  ]);
  const cards = createGpuCards({ run, now: clock.now });
  const first = await cards.list();
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.cards.length, 2);
  assert.strictEqual(first.cards[0].label, 'GeForce RTX 4090, 24 GB (card …5555)');
  await cards.list();
  assert.strictEqual(calls.length, 1, 'a failed run is kept too: a hanging nvidia-smi is not asked for every request');
  await cards.list({ fresh: true });
  assert.strictEqual(calls.length, 2, 'fresh asks again even after a failure');
  clock.advance(11000);
  await cards.list();
  assert.strictEqual(calls.length, 3, 'after the 10 s the list is asked for again');
});

test('list: each card gets its chip from the second query, made in the same list() call', async () => {
  // an id in capitals still finds its card
  const answer = { code: 0, stdout: 'GPU-11111111-2222-3333-4444-555555555555, 8.6\nGPU-AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE, 12.0\n' };
  const { run, calls, chipCalls } = scripted([{ code: 0, stdout: TWO_CARDS }], answer);
  const cards = createGpuCards({ run });
  const res = await cards.list();
  assert.deepStrictEqual(res.cards.map((c) => c.chip), [86, 120]);
  assert.deepStrictEqual(chipCalls, [['--query-gpu=uuid,compute_cap', '--format=csv,noheader']]);
  assert.strictEqual(calls.length, 1);
  await cards.list();
  assert.strictEqual(chipCalls.length, 1, 'the chips come with the cached list');
});

test('list: a failed, throwing or odd chip query leaves the list alone and the chips null', async () => {
  for (const answer of [{ code: 2, stdout: '' }, { code: 'TIMEOUT', stdout: '' }, new Error('boom'), { code: 0, stdout: 'garbage\n, \nGPU-11111111-2222-3333-4444-555555555555, [N/A]\n' }]) {
    const { run } = scripted([{ code: 0, stdout: TWO_CARDS }], answer);
    const res = await createGpuCards({ run }).list();
    assert.strictEqual(res.ok, true, String(answer));
    assert.deepStrictEqual(res.cards.map((c) => c.chip), [null, null]);
  }
  // the chip query running in parallel: a list that fails keeps its good lines, with chips when they came
  const { run } = scripted([{ code: 15, stdout: TWO_CARDS }], { code: 0, stdout: 'GPU-11111111-2222-3333-4444-555555555555, 7.5\n' });
  const res = await createGpuCards({ run }).list();
  assert.strictEqual(res.ok, false);
  assert.deepStrictEqual(res.cards.map((c) => c.chip), [75, null]);
});

test('list on macOS makes no chip query either', async () => {
  const { run, calls, chipCalls } = scripted([]);
  await createGpuCards({ run, platform: 'darwin' }).list();
  assert.deepStrictEqual([calls, chipCalls], [[], []]);
});

test('list time-out is not a crash', async () => {
  const { run } = scripted([{ code: 'TIMEOUT', stdout: '' }]);
  const res = await createGpuCards({ run }).list();
  assert.deepStrictEqual(res, { ok: false, cards: [], installed: true }, 'a time-out: it is installed');
});

test('list: installed is false only for ENOENT; an exit code (15 with cards, 6 without) and a thrown run still mean installed', async () => {
  for (const code of [15, 6, 9, 'TIMEOUT', 'UNKNOWN', 0]) {
    const { run } = scripted([{ code, stdout: '' }]);
    assert.strictEqual((await createGpuCards({ run }).list()).installed, true, String(code));
  }
  const throwing = async () => { throw new Error('boom'); };
  assert.deepStrictEqual(await createGpuCards({ run: throwing }).list(), { ok: false, cards: [], installed: true });
  const { run } = scripted([{ code: 15, stdout: TWO_CARDS }]);
  const partial = await createGpuCards({ run }).list();
  assert.strictEqual(partial.ok, false); assert.strictEqual(partial.installed, true); assert.ok(partial.cards.length > 0);
});

test('list caches for 10 s, fresh skips the cache, two calls at once share one run', async () => {
  const clock = fakeClock();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { run, calls } = scripted([{ code: 0, stdout: TWO_CARDS }]);
  const cards = createGpuCards({ run, now: clock.now });
  const both = Promise.all([cards.list(), cards.list()]);
  release();
  const [a, b] = await both;
  assert.strictEqual(calls.length, 1, 'calls at the same time share one run');
  assert.strictEqual(a, b);
  await cards.list();
  assert.strictEqual(calls.length, 1, 'inside 10 s the cache answers');
  clock.advance(9999);
  await cards.list();
  assert.strictEqual(calls.length, 1, 'still inside 10 s');
  clock.advance(2);
  await cards.list();
  assert.strictEqual(calls.length, 2, 'after 10 s it asks again');
  await cards.list({ fresh: true });
  assert.strictEqual(calls.length, 3, 'fresh always asks');
});

test('status: a bad id is missing without any run', async () => {
  const { run, calls } = scripted([]);
  const cards = createGpuCards({ run });
  assert.strictEqual(await cards.status('not-a-card'), 'missing');
  assert.strictEqual(await cards.status(''), 'missing');
  assert.strictEqual(await cards.status(null), 'missing');
  assert.deepStrictEqual(calls, []);
});

test('status: a card in the list is present', async () => {
  const { run, calls } = scripted([{ code: 0, stdout: TWO_CARDS }]);
  const cards = createGpuCards({ run });
  assert.strictEqual(await cards.status(CARD_A), 'present');
  assert.strictEqual(calls.length, 1, 'no second, targeted run');
});

test('status: not in the list and the targeted run sees it', async () => {
  const { run, calls } = scripted([
    { code: 0, stdout: '0, GPU-11111111-2222-3333-4444-555555555555, NVIDIA GeForce RTX 4090, 24576, 20000\n' },
    { code: 0, stdout: CARD_B + '\n' }
  ]);
  const cards = createGpuCards({ run });
  assert.strictEqual(await cards.status(CARD_B), 'present');
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[1], ['--id=' + CARD_B, '--query-gpu=uuid', '--format=csv,noheader']);
});

test('status: a good list without the card means missing', async () => {
  const { run } = scripted([{ code: 0, stdout: '' }]);
  const cards = createGpuCards({ run });
  assert.strictEqual(await cards.status(CARD_A), 'missing');
});

test('status: a failed list and exit code 6 means missing', async () => {
  const { run } = scripted([{ code: 15, stdout: '' }, { code: 6, stdout: '' }]);
  const cards = createGpuCards({ run });
  assert.strictEqual(await cards.status(CARD_A), 'missing');
});

test('status: time-out, ENOENT or another code means unknown', async () => {
  for (const answer of [{ code: 'TIMEOUT', stdout: '' }, { code: 'ENOENT', stdout: '' }, { code: 3, stdout: '' }]) {
    const { run } = scripted([{ code: 15, stdout: '' }, answer]);
    const cards = createGpuCards({ run });
    assert.strictEqual(await cards.status(CARD_A), 'unknown', JSON.stringify(answer));
  }
});

test('status caches per card for 10 s, fresh asks again', async () => {
  const clock = fakeClock();
  // Every run answers with an empty list, so each targeted question is the second call.
  const { run, calls } = scripted([{ code: 0, stdout: '' }, { code: 0, stdout: '' }]);
  const cards = createGpuCards({ run, now: clock.now });
  assert.strictEqual(await cards.status(CARD_A), 'missing');
  assert.strictEqual(calls.length, 2, 'a list, then the targeted question');
  assert.strictEqual(await cards.status(CARD_A), 'missing');
  assert.strictEqual(calls.length, 2, 'the second call is the cache');
  clock.advance(10001);
  assert.strictEqual(await cards.status(CARD_A), 'missing');
  assert.strictEqual(calls.length, 4, 'after 10 s it asks again');
  assert.strictEqual(await cards.status(CARD_A, { fresh: true }), 'missing');
  assert.strictEqual(calls.length, 6, 'fresh always asks');
  assert.strictEqual(await cards.status(CARD_B), 'missing');
  assert.strictEqual(calls.length, 7, 'another card reuses the fresh list, then asks about itself');
});

test('snapshot is the last list result and never starts a process', async () => {
  const { run, calls } = scripted([{ code: 0, stdout: TWO_CARDS }]);
  const cards = createGpuCards({ run });
  assert.strictEqual(cards.snapshot(), null);
  const res = await cards.list();
  assert.strictEqual(cards.snapshot(), res);
  assert.strictEqual(calls.length, 1);
});

/* ------------------------------------------------------------------ on-card.sh */

/** Where a command lives: sh's `command -v`, else the usual places. */
function commandPath(name) {
  const found = cp.spawnSync('command', ['-v', name], { encoding: 'utf8', shell: '/bin/sh' }).stdout.trim().split('\n')[0];
  if (found && fs.existsSync(found)) return found;
  for (const place of [path.join('/usr/bin', name), path.join('/bin', name)]) {
    if (fs.existsSync(place)) return place;
  }
  return null;
}

/** A folder with links to the few commands the wrapper needs, nothing else. */
function makeBin(links) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-card-bin-'));
  for (const name of links) {
    const real = commandPath(name);
    if (real) fs.symlinkSync(real, path.join(dir, name));
  }
  return dir;
}

/** A stand-in nvidia-smi: it "has" the card named in FAKE_CARD, else exit 6. */
function writeFakeSmi(dir) {
  const file = path.join(dir, 'nvidia-smi');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'id=',
    'for a in "$@"; do',
    '  case "$a" in --id=*) id=${a#--id=} ;; esac',
    'done',
    'if [ -n "$FAKE_CARD" ] && [ "$id" = "$FAKE_CARD" ]; then printf "%s\\n" "$FAKE_CARD"; exit 0; fi',
    'exit 6'
  ].join('\n') + '\n');
  fs.chmodSync(file, 0o755);
  // The wrapper puts this folder first on PATH itself, so the real nvidia-smi is never reached.
  return dir;
}

function runOnCard(args, env = {}) {
  return cp.spawnSync('sh', [ON_CARD, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('on-card.sh runs the program on the card, arguments, exit code and environment intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-card-'));
  writeFakeSmi(dir);
  const out = path.join(dir, 'out');
  // A small program of its own, so the arguments stay exactly as written.
  const program = path.join(dir, 'program.sh');
  fs.writeFileSync(program, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$1" "$2" "$LD_LIBRARY_PATH" > "$3"\nexit 7\n');
  fs.chmodSync(program, 0o755);
  const res = runOnCard(
    [CARD_A, 'the card is gone', program, 'a b', 'q"uote', out],
    { PATH: dir + ':' + process.env.PATH, FAKE_CARD: CARD_A, LD_LIBRARY_PATH: '/fake/libs' }
  );
  assert.strictEqual(res.status, 7, `the exit code comes back (stderr: ${JSON.stringify(res.stderr)})`);
  assert.strictEqual(res.stderr, '');
  const written = fs.readFileSync(out, 'utf8').trim().split('|');
  assert.strictEqual(written[0], 'a b', 'an argument with a space arrives whole');
  assert.strictEqual(written[1], 'q"uote', 'an argument with a quote arrives whole');
  assert.strictEqual(written[2], '/fake/libs', 'the program keeps its environment; only nvidia-smi ran without LD_LIBRARY_PATH');
});

test('on-card.sh refuses when the card is not there', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-card-'));
  writeFakeSmi(dir);
  const marker = path.join(dir, 'ran');
  const res = runOnCard(
    [CARD_A, 'card GPU-1111…5555 is gone, refusing to start', '/bin/sh', '-c', 'touch "$1"', 'x', marker],
    { FAKE_CARD: CARD_B }
  );
  assert.strictEqual(res.status, 78);
  assert.strictEqual(res.stderr, 'card GPU-1111…5555 is gone, refusing to start\n');
  assert.strictEqual(fs.existsSync(marker), false, 'the program did not run');
});

test("on-card.sh: a card of exactly '-' prints the sentence and exits 78 without asking nvidia-smi", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-card-'));
  const asked = path.join(dir, 'asked');
  // a stand-in nvidia-smi that would say yes to anything and leave a trace when it is asked at all
  fs.writeFileSync(path.join(dir, 'nvidia-smi'), `#!/bin/sh\ntouch ${asked}\nprintf '%s\\n' "$FAKE_CARD"\n`, { mode: 0o755 });
  const marker = path.join(dir, 'ran');
  const res = runOnCard(['-', 'M can\'t run on that card', '/bin/sh', '-c', 'touch "$1"', 'x', marker],
    { PATH: dir + ':' + process.env.PATH, FAKE_CARD: '-' });
  assert.strictEqual(res.status, 78);
  assert.strictEqual(res.stderr, "M can't run on that card\n");
  assert.strictEqual(fs.existsSync(asked), false, 'nvidia-smi was not asked');
  assert.strictEqual(fs.existsSync(marker), false, 'the program did not run');
  assert.strictEqual(runOnCard(['--', 's', '/bin/true'], { PATH: dir + ':' + process.env.PATH }).status, 78, 'any other word is still a card id the usual way (here: not there)');
});

test('on-card.sh refuses when nvidia-smi is not on PATH', () => {
  const bin = makeBin(['sh', 'env', 'grep', 'timeout', 'printf']);
  const res = cp.spawnSync('sh', [ON_CARD, CARD_A, 'no nvidia-smi here', '/bin/true'],
    { encoding: 'utf8', env: { PATH: bin } });
  assert.strictEqual(res.status, 78);
  assert.strictEqual(res.stderr, 'no nvidia-smi here\n');
});

test('on-card.sh execs the program, so it keeps the process id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-card-'));
  writeFakeSmi(dir);
  const child = cp.spawn('sh', [ON_CARD, CARD_A, 'gone', process.execPath, '-e', 'console.log(process.pid)', ''],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: dir + ':' + process.env.PATH, FAKE_CARD: CARD_A } });
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  child.stderr.on('data', () => {});
  child.on('close', (code) => {
    assert.strictEqual(code, 0);
    assert.strictEqual(Number(printed.trim()), child.pid, 'the program is the sh process');
  });
});
// The real runner against a stand-in nvidia-smi on PATH (never the real one): a driver that says "no such card" (exit 6) is 'missing'.
test('default runner: exit code 6 stays a number, so a card that is gone is missing, not unknown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-cards-run-'));
  fs.writeFileSync(path.join(dir, 'nvidia-smi'), '#!/bin/sh\ncase "$1" in --id=*) exit 6;; *) exit 9;; esac\n', { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = dir + path.delimiter + old;
  try {
    const g = createGpuCards({ platform: 'linux' });
    assert.strictEqual((await g.list()).ok, false);
    assert.strictEqual(await g.status('GPU-11111111-2222-3333-4444-555555555555'), 'missing');
  } finally { process.env.PATH = old; }
});
test('a failed list is kept for 10 s too: a hanging nvidia-smi is asked once, not for every request', async () => {
  let runs = 0; let t = 0;
  // the chip query every list also makes is not counted: it runs in the same list() call
  const g = createGpuCards({ platform: 'linux', now: () => t, run: async (args) => { if (!String(args[0]).includes('compute_cap')) runs++; return { code: 'TIMEOUT', stdout: '' }; } });
  await g.list(); await g.list(); assert.strictEqual(runs, 1);
  t = 10001; await g.list(); assert.strictEqual(runs, 2);
});

test('two callers that ask about the same card while the list is read share one targeted run', async () => {
  let targeted = 0;
  const g = createGpuCards({ platform: 'linux', run: async (args) => { if (String(args[0]).startsWith('--id=')) { targeted++; await new Promise((r) => setTimeout(r, 20)); return { code: 'TIMEOUT', stdout: '' }; } await new Promise((r) => setTimeout(r, 10)); return { code: 'TIMEOUT', stdout: '' }; } });
  const id = 'GPU-11111111-2222-3333-4444-555555555555';
  assert.deepStrictEqual(await Promise.all([g.status(id), g.status(id), g.status(id)]), ['unknown', 'unknown', 'unknown']);
  assert.strictEqual(targeted, 1);
});
