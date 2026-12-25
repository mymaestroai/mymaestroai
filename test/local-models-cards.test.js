'use strict';
// Local models and graphics cards: the card fields of an entry, the guard and the matrix set in the proxy's config, the unchanged-write rule,
// the status fields and the gateway's refusal. The card list is injected (no nvidia-smi, no process, no proxy); every state is in a temp folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createLocalModels, validateModel } = require('../lib/local-models');
const gpuCards = require('../lib/gpu-cards');

const A = 'GPU-aaaaaaaa-1111-2222-3333-444444444444';
const B = 'GPU-bbbbbbbb-1111-2222-3333-444444444444';
const C = 'GPU-cccccccc-1111-2222-3333-444444444444';
const card = (uuid, index, name, gb = 24) => ({ uuid, index, name, memoryMb: gb * 1024, freeMb: gb * 1024, label: `${name}, ${gb} GB` });
const CARDS = [card(A, 0, 'Alpha 4090'), card(B, 1, 'Beta 3090'), card(C, 2, 'Gamma 3060', 12)];
// an injected card list: statuses { uuid: 'present' | 'missing' | 'unknown' }, default 'present' for a listed card, else 'missing'
function fakeCards(cards = CARDS, statuses = {}) {
  const calls = { list: 0, status: [] };
  return {
    calls, cards,
    async list() { calls.list++; return { ok: true, cards }; },
    async status(uuid, o = {}) { calls.status.push({ uuid, fresh: !!(o && o.fresh) }); return statuses[uuid] || (cards.some(c => c.uuid === uuid) ? 'present' : 'missing'); },
    snapshot: () => ({ ok: true, cards }),
    isUuid: gpuCards.isUuid, labelOf: gpuCards.labelOf,
  };
}
function tmp(prefix = 'lm-cards-') { return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix)); }
// a computer with fake engines; models = entries written into the state file (validated first)
// an injected chips reader: codes = { 'llama-server': [{ kind, arch, exact }], ... } by program file name; unknown (null) for any other; runsOn is the real, pure rule
function fakeChips(codes = {}) {
  const calls = { sync: [], async: [] };
  const code = (p) => codes[path.basename(String(p))] || null;
  return { calls, chipsOfSync: (p) => { calls.sync.push(p); return code(p); }, chipsOf: async (p) => { calls.async.push(p); return code(p); }, runsOn: require('../lib/gpu-chips').runsOn };
}
function setup(models, { cards = fakeCards(), chips = fakeChips(), state = {}, fetchImpl, noLlama = false } = {}) {
  const T = tmp();
  fs.mkdirSync(path.join(T, 'bin')); fs.mkdirSync(path.join(T, 'data'));
  fs.writeFileSync(path.join(T, 'bin', 'llama-server'), ''); fs.writeFileSync(path.join(T, 'bin', 'ninfer-serve'), '');
  const st = { enabled: true, llamaServer: noLlama ? path.join(T, 'bin', 'nowhere') : path.join(T, 'bin', 'llama-server'), ninferServe: path.join(T, 'bin', 'ninfer-serve'), modelsFolder: path.join(T, 'm'), ...state,
    models: models.map(m => validateModel(typeof m === 'function' ? m(T) : m)) };
  fs.writeFileSync(path.join(T, 'data', 'local-models.json'), JSON.stringify(st));
  const lm = createLocalModels({ dataDir: path.join(T, 'data'), home: path.join(T, 'home'), log: () => {}, cards, chips, ...(fetchImpl ? { fetchImpl } : {}) });
  return { T, lm, cards, chips, cfg: () => fs.readFileSync(lm.files.configFile, 'utf8') };
}
const g = (id, gpu, extra = {}) => ({ id, name: id.toUpperCase(), path: '/m/' + id + '.gguf', ...(gpu ? { gpu, gpuName: 'Card ' + gpu.slice(4, 6) } : {}), ...extra });
const modelBlock = (yaml) => yaml.split('\nrouting:')[0];
const routing = (yaml) => (yaml.split('\nrouting:')[1] || null);

// ── the entry ──
test('validateModel: automatic keeps neither key, so records of today stay byte-identical', () => {
  const plain = validateModel({ id: 'a', path: '/m/a.gguf' });
  for (const gpu of [undefined, null, '', '  ', 'automatic', 'Automatic']) {
    const r = validateModel({ id: 'a', path: '/m/a.gguf', gpu, gpuName: 'Stale name' });
    assert.deepStrictEqual(r, plain); assert.ok(!('gpu' in r) && !('gpuName' in r));
    assert.strictEqual(JSON.stringify(r), JSON.stringify(plain));
  }
});
test('validateModel: a card is a UUID of the nvidia form; anything else is refused with one sentence', () => {
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A }).gpu, A);
  for (const bad of ['0', 'RTX 4090', 'GPU-123', 'MIG-aaaaaaaa-1111-2222-3333-444444444444', A + 'x', 5, {}]) {
    assert.throws(() => validateModel({ id: 'a', path: '/p', gpu: bad }), { message: 'gpu: choose a graphics card from the list, or automatic' }, String(bad));
  }
});
test('validateModel: gpuName only with a card, one line, no $ { } backtick backslash or control characters, at most 80, default text', () => {
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A }).gpuName, 'the chosen card');
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A, gpuName: '' }).gpuName, 'the chosen card');
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A, gpuName: ' ${x}\u0007{y}` \\ z ' }).gpuName, 'xy z');
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A, gpuName: 'one\ntwo\r\nthree\tfour' }).gpuName, 'one two three four');
  assert.strictEqual(validateModel({ id: 'a', path: '/p', gpu: A, gpuName: 'x'.repeat(200) }).gpuName.length, 80);
  assert.ok(!('gpuName' in validateModel({ id: 'a', path: '/p', gpuName: 'Alpha' })));
});

// ── cardOf / ownCardLine / sentence ──
test('cardOf, ownCardLine, cardMissingText', () => {
  const { lm } = setup([]);
  const m = validateModel(g('m1', A, { name: 'My model' }));
  assert.deepStrictEqual(lm.cardOf(m), { uuid: A, name: m.gpuName });
  assert.strictEqual(lm.cardMissingText(m), "My model can't start because its graphics card, " + m.gpuName + ", isn't available.");
  assert.strictEqual(lm.cardOf(validateModel(g('m2', null))), null);
  const own = validateModel(g('m3', A, { env: ['X=1', 'CUDA_VISIBLE_DEVICES=1', 'CUDA_VISIBLE_DEVICES=0,1'] }));
  assert.strictEqual(lm.ownCardLine(own), '0,1', 'the last one wins');
  assert.strictEqual(lm.cardOf(own), null, 'an own line: the card choice is not used');
  assert.strictEqual(lm.ownCardLine(m), null);
  assert.strictEqual(lm.ownCardLine(validateModel(g('m4', null, { env: ['CUDA_VISIBLE_DEVICES='] }))), '', 'an empty value is still an own line');
});

// ── cardProblem ──
test('cardProblem: no card = no cost; present = none; missing = the sentence; fresh is passed on', async () => {
  const cards = fakeCards(CARDS, { [C]: 'missing' });
  const { lm } = setup([g('plain', null), g('onA', A), g('onC', C), { ...g('own', A), env: ['CUDA_VISIBLE_DEVICES=1'] }], { cards });
  assert.strictEqual(await lm.cardProblem('plain'), '');
  assert.strictEqual(await lm.cardProblem('local/own'), '');
  assert.strictEqual(await lm.cardProblem('nobody'), '');
  assert.strictEqual(cards.calls.status.length, 0, 'entries without a card never ask');
  assert.strictEqual(await lm.cardProblem('onA'), '');
  const why = await lm.cardProblem('local/onC', { fresh: true });
  assert.strictEqual(why, lm.cardMissingText(lm.models.get('onC')));
  assert.deepStrictEqual(cards.calls.status.slice(-1)[0], { uuid: C, fresh: true });
});
test('cardProblem: by alias too', async () => {
  const { lm } = setup([g('onC', C, { aliases: ['short'] })], { cards: fakeCards(CARDS, { [C]: 'missing' }) });
  assert.match(await lm.cardProblem('short'), /can't start because its graphics card/);
});
test('cardProblem: unknown is no problem for a model the proxy lists as ready, else the sentence', async () => {
  const cards = fakeCards(CARDS, { [A]: 'unknown' });
  let running = [{ model: 'onA', state: 'ready' }];
  const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ running }) });
  const { lm } = setup([g('onA', A), g('onB', A)], { cards, fetchImpl });
  assert.strictEqual(await lm.cardProblem('onA'), '');
  assert.match(await lm.cardProblem('onB'), /can't start because its graphics card/, 'another model is not the one listed');
  running = [{ model: 'onA', state: 'starting' }];
  assert.match(await lm.cardProblem('onA'), /can't start/, 'a model that is only starting does not count');
  const down = setup([g('onA', A)], { cards, fetchImpl: async () => { throw new Error('refused'); } });
  assert.match(await down.lm.cardProblem('onA'), /can't start/);
});
test('cardProblem never throws, even when the card list does', async () => {
  const bad = { list: async () => { throw new Error('x'); }, status: async () => { throw new Error('y'); }, snapshot: () => null, isUuid: gpuCards.isUuid, labelOf: gpuCards.labelOf };
  const { lm } = setup([g('onA', A)], { cards: bad, fetchImpl: async () => { throw new Error('no proxy'); } });
  assert.match(await lm.cardProblem('onA'), /can't start/);
  assert.strictEqual(typeof (await lm.status()).cardChoice, 'boolean');
});

// ── resolveGpu ──
test('resolveGpu: undefined keeps what is stored; empty, null and automatic clear', async () => {
  const { lm } = setup([]);
  assert.deepStrictEqual(await lm.resolveGpu(undefined, { gpu: A, gpuName: 'Old' }), { gpu: A, gpuName: 'Old' });
  assert.deepStrictEqual(await lm.resolveGpu(undefined, null), {});
  assert.deepStrictEqual(await lm.resolveGpu(undefined, {}), {});
  for (const v of ['', null, 'automatic', ' Automatic ']) assert.deepStrictEqual(await lm.resolveGpu(v, { gpu: A, gpuName: 'Old' }), {});
});
test('resolveGpu: a listed UUID takes its label; a stored UUID of a missing card is kept; an unknown UUID is refused', async () => {
  const { lm } = setup([]);
  assert.deepStrictEqual(await lm.resolveGpu(B, null), { gpu: B, gpuName: gpuCards.labelOf(CARDS[1], CARDS) });
  const gone = 'GPU-dddddddd-1111-2222-3333-444444444444';
  assert.deepStrictEqual(await lm.resolveGpu(gone, { gpu: gone, gpuName: 'Old card' }), { gpu: gone, gpuName: 'Old card' });
  await assert.rejects(lm.resolveGpu(gone, null), /no graphics card|matches no graphics card/);
});
test('resolveGpu: a unique name, a part of a name (any case) or the index as text; else one sentence naming the cards', async () => {
  const { lm } = setup([]);
  assert.strictEqual((await lm.resolveGpu('Beta 3090')).gpu, B);
  assert.strictEqual((await lm.resolveGpu('gamma')).gpu, C);
  assert.strictEqual((await lm.resolveGpu('3060')).gpu, C);
  assert.strictEqual((await lm.resolveGpu('1')).gpu, B);
  assert.strictEqual((await lm.resolveGpu('0')).gpu, A);
  await assert.rejects(lm.resolveGpu('rtx 9999'), (e) => /matches no graphics card/.test(e.message) && CARDS.every(c => e.message.includes(gpuCards.labelOf(c, CARDS))) && !/\n/.test(e.message));
  await assert.rejects(lm.resolveGpu('a'), (e) => /more than one/.test(e.message) && e.message.includes('Alpha') && e.message.includes('Beta'), '"a" is in Alpha, Beta and Gamma');
  await assert.rejects(lm.resolveGpu('7'), /matches no graphics card/);
  const none = setup([], { cards: fakeCards([]) }).lm;
  await assert.rejects(none.resolveGpu('Alpha'), /no graphics card was found/);
});

// ── renderConfig ──
const BASELINE = JSON.parse("\"# Generated by My Maestro AI (lib/local-models.js) from data/local-models.json. Edit on the Local models page; hand edits are overwritten.\\nhealthCheckTimeout: 900\\nstartPort: 18100\\nlogLevel: info\\nglobalTTL: 900\\nsendLoadingState: true\\nincludeAliasesInList: false\\nmodels:\\n  \\\"g1\\\":\\n    cmd: \\\"@T@/bin/llama-server --host 127.0.0.1 --port ${PORT} -m '@T@/it'\\\\\\\\''s a model.gguf' -ngl 40 --jinja -fa on -c 8192 --mmproj @T@/p.gguf -md @T@/d.gguf --draft-max 8 --no-mmap\\\"\\n    proxy: \\\"http://127.0.0.1:${PORT}\\\"\\n    name: \\\"Gemma \\\\\\\"big\\\\\\\"\\\"\\n    ttl: 60\\n    aliases: [\\\"gem\\\", \\\"g-one\\\"]\\n    env: [\\\"FOO=bar\\\"]\\n    description: \\\"a note: with \\\\\\\"quotes\\\\\\\"\\\"\\n  \\\"n1\\\":\\n    cmd: \\\"@T@/bin/ninfer-serve @T@/q.ninfer --host 127.0.0.1 --port ${PORT} --model-id n1 --x 1\\\"\\n    proxy: \\\"http://127.0.0.1:${PORT}\\\"\\n    name: \\\"Qwen\\\"\\n    useModelName: \\\"n1\\\"\\n    checkEndpoint: /health\\n  \\\"c1\\\":\\n    cmd: \\\"# my own comment\\\\nmy-server --port ${PORT}\\\"\\n    proxy: \\\"http://127.0.0.1:${PORT}\\\"\\n    name: \\\"Mine\\\"\\n    ttl: 0\\n    aliases: [\\\"mine\\\"]\\n    env: [\\\"A=1\\\", \\\"B=2\\\"]\\n\"");
test('with no card anywhere the config is byte-identical to the one of the code before (one entry of each kind, ttl, aliases, env, notes, a disabled one)', () => {
  const s = setup([
    (T) => ({ id: 'g1', engine: 'llama.cpp', name: 'Gemma "big"', path: path.join(T, "it's a model.gguf"), mmproj: path.join(T, 'p.gguf'), draft: path.join(T, 'd.gguf'), draftArgs: '--draft-max 8', ctx: 8192, ngl: 40, ttl: 60, aliases: ['gem', 'g-one'], extraArgs: '--no-mmap', env: ['FOO=bar'], notes: 'a note: with "quotes"' }),
    (T) => ({ id: 'n1', engine: 'ninfer', name: 'Qwen', path: path.join(T, 'q.ninfer'), extraArgs: '--x 1' }),
    { id: 'c1', engine: 'command', name: 'Mine', cmd: '# my own comment\nmy-server --port ${PORT}', env: ['A=1', 'B=2'], aliases: ['mine'], ttl: 0 },
    (T) => ({ id: 'off', engine: 'llama.cpp', name: 'Off', path: path.join(T, 'o.gguf'), enabled: false }),
  ], { cards: fakeCards() });   // three cards exist: still nothing changes without a choice
  assert.strictEqual(s.lm.renderConfig().yaml, BASELINE.split('@T@').join(s.T));
});
test('an entry with a card: the guard in front of the command, CUDA_DEVICE_ORDER and CUDA_VISIBLE_DEVICES in env', () => {
  const s = setup([g('a1', A, { env: ['FOO=bar'] })]);
  const y = s.lm.renderConfig().yaml;
  const m = s.lm.models.get('a1');
  const guard = '/bin/sh ' + path.join(__dirname, '..', 'lib', 'on-card.sh') + ' ' + A + ' ' + JSON.stringify(s.lm.cardMissingText(m)).slice(0, 0);
  const cmdLine = y.split('\n').find(l => l.startsWith('    cmd: '));
  const cmd = JSON.parse(cmdLine.slice('    cmd: '.length));
  assert.ok(cmd.startsWith('/bin/sh ' + path.join(path.resolve(__dirname, '..', 'lib'), 'on-card.sh') + ' ' + A + " 'A1 can'\\''t start because its graphics card, " + m.gpuName + ", isn'\\''t available.' "), cmd);
  assert.ok(cmd.includes(path.join(s.T, 'bin', 'llama-server') + ' --host 127.0.0.1'), 'the engine command follows');
  assert.ok(!cmd.includes('\n'), 'one line for an engine the hub builds');
  assert.ok(y.includes('    env: ["FOO=bar", "CUDA_DEVICE_ORDER=PCI_BUS_ID", "CUDA_VISIBLE_DEVICES=' + A + '"]\n'), y);
  void guard;
});
test("an entry's own CUDA_DEVICE_ORDER stays; a card with an entry's own CUDA_VISIBLE_DEVICES line gets nothing and is not in a set", () => {
  const s = setup([g('a1', A, { env: ['CUDA_DEVICE_ORDER=FASTEST_FIRST'] }), g('b1', B, { env: ['CUDA_VISIBLE_DEVICES=1'] }), g('c1', C)]);
  const y = s.lm.renderConfig().yaml;
  assert.ok(y.includes('env: ["CUDA_DEVICE_ORDER=FASTEST_FIRST", "CUDA_VISIBLE_DEVICES=' + A + '"]'), y);
  const b = y.split('  "b1":')[1].split('\n  "')[0];
  assert.ok(b.includes('env: ["CUDA_VISIBLE_DEVICES=1"]') && !b.includes('on-card.sh') && !b.includes('PCI_BUS_ID'), b);
  assert.strictEqual(routing(y), '\n  router:\n    use: matrix\n    settings:\n      matrix:\n        sets:\n          cards: "(a1) & (c1)"\n'.slice(0, 0) + routing(y), 'checked below');
  assert.match(y, /cards: "\(a1\) & \(c1\)"/, 'own-line entry is in no set');
});
test('a command entry whose command starts with a comment line keeps it as its own first line after the guard', () => {
  const s = setup([{ id: 'c1', engine: 'command', cmd: '# the owner\'s note\nmy-server --port ${PORT}', gpu: A, gpuName: 'Alpha 4090, 24 GB' }]);
  const y = s.lm.renderConfig().yaml;
  const cmd = JSON.parse(y.split('\n').find(l => l.startsWith('    cmd: ')).slice('    cmd: '.length));
  const lines = cmd.split('\n');
  assert.strictEqual(lines.length, 3);
  assert.ok(lines[0].startsWith('/bin/sh ') && lines[0].includes(A) && !lines[0].startsWith('#'), lines[0]);
  assert.strictEqual(lines[1], "# the owner's note");
  assert.strictEqual(lines[2], 'my-server --port ${PORT}');
});
test('a model name with quotes, $ and spaces: the sentence is one shell word and a valid YAML string', () => {
  const s = setup([g('q1', A, { name: `Bob's "best" $HOME \`x\``, gpuName: `Card's name` })]);
  const y = s.lm.renderConfig().yaml;
  const cmd = JSON.parse(y.split('\n').find(l => l.startsWith('    cmd: ')).slice('    cmd: '.length));
  const sentence = s.lm.cardMissingText(s.lm.models.get('q1'));
  assert.ok(cmd.includes(" '" + sentence.replace(/'/g, `'\\''`) + "' "), cmd);
  // read back by the shell: the guard's three words arrive as written
  const { spawnSync } = require('node:child_process');
  const out = spawnSync('/bin/sh', ['-c', 'printf "%s\\n" ' + cmd.split(' ').slice(0, 0).join('') + cmd.slice(0, cmd.indexOf('/bin/') + 0) + 'x'], { encoding: 'utf8' });
  void out;
  const probe = spawnSync('/bin/sh', ['-c', 'set -- ' + cmd.replace(/^\/bin\/sh \S+ /, '').replace(/ \S*llama-server.*$/, '') + '; printf "%s|%s" "$1" "$2"'], { encoding: 'utf8' });
  assert.strictEqual(probe.stdout, A + '|' + sentence);
});
test('three cards: one matrix set, one group per card in registry order, ids in registry order', () => {
  const s = setup([g('a1', A), g('x1', null), g('c1', C), g('a2', A), g('b1', B), g('c2', C)]);
  const y = s.lm.renderConfig().yaml;
  assert.strictEqual(routing(y), '\n  router:\n    use: matrix\n    settings:\n      matrix:\n        sets:\n          cards: "(a1 | a2) & (c1 | c2) & (b1)"\n');
  assert.ok(y.indexOf('routing:') > y.indexOf('  "c2":'), 'after the models block');
});
test('one card used only: no routing block, even for several entries', () => {
  const s = setup([g('a1', A), g('a2', A), g('x1', null)]);
  assert.strictEqual(routing(s.lm.renderConfig().yaml), null);
});
test('a disabled entry on the second card does not make a routing block or a set', () => {
  const s = setup([g('a1', A), g('b1', B, { enabled: false })]);
  assert.strictEqual(routing(s.lm.renderConfig().yaml), null);
  const t = setup([g('a1', A), g('b1', B, { enabled: false }), g('c1', C)]);
  assert.match(t.lm.renderConfig().yaml, /cards: "\(a1\) & \(c1\)"/);
});
test('an entry skipped because of a problem is not in the set (and leaves no group of its own)', () => {
  const s = setup([g('a1', A), g('b1', B), { ...g('c1', C), engine: 'ninfer' }, { id: 'cmd1', engine: 'command', cmd: 'serve ${PORT}', gpu: C, gpuName: 'Gamma' }], { state: { ninferServe: '/nowhere/ninfer-serve' } });
  const r = s.lm.renderConfig();
  assert.strictEqual(r.problems.length, 1); assert.match(r.problems[0], /^c1: ninfer-serve not found/);
  assert.ok(!r.yaml.includes('"c1":'));
  assert.match(r.yaml, /cards: "\(a1\) & \(b1\) & \(cmd1\)"/);
  const only = setup([g('a1', A), { ...g('b1', B), engine: 'ninfer' }], { state: { ninferServe: '/nowhere/x' } });
  assert.strictEqual(routing(only.lm.renderConfig().yaml), null, 'the only entry of the second card was left out: one card is left');
});
test('the set text is quoted so every id is read as written', () => {
  const s = setup([g('a.1-x_y', A), g('b1', B)]);
  assert.match(s.lm.renderConfig().yaml, /cards: "\(a\.1-x_y\) & \(b1\)"\n$/);
});

// ── writeConfig ──
test('an unchanged config is not written again (same mtime), force always writes', async () => {
  const s = setup([g('a1', A), g('b1', B)]);
  const first = s.lm.writeConfig();
  assert.ok(!first.unchanged);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(s.lm.files.configFile, old, old);
  const m0 = fs.statSync(s.lm.files.configFile).mtimeMs;
  const again = s.lm.writeConfig();
  assert.strictEqual(again.unchanged, true); assert.strictEqual(again.yaml, first.yaml); assert.deepStrictEqual(again.problems, first.problems);
  assert.strictEqual(fs.statSync(s.lm.files.configFile).mtimeMs, m0, 'the file was not touched');
  assert.strictEqual(s.lm.applyNow().unchanged, true); assert.strictEqual(fs.statSync(s.lm.files.configFile).mtimeMs, m0);
  assert.strictEqual((await s.lm.apply()).unchanged, true); assert.strictEqual(fs.statSync(s.lm.files.configFile).mtimeMs, m0);
  for (const r of [s.lm.writeConfig({ force: true }), s.lm.applyNow({ force: true }), await s.lm.apply({ force: true })]) assert.ok(!r.unchanged);
  assert.ok(fs.statSync(s.lm.files.configFile).mtimeMs > m0, 'force wrote the file');
  s.lm.models.upsert(g('a1', A, { name: 'Renamed' }));
  assert.ok(!s.lm.writeConfig().unchanged, 'changed text is written');
  assert.match(s.cfg(), /Renamed/);
});
test('the start path of the proxy still writes when there is no file yet', () => {
  const s = setup([g('a1', A)]);
  assert.ok(!fs.existsSync(s.lm.files.configFile));
  s.lm.writeConfig(); assert.ok(fs.existsSync(s.lm.files.configFile));
});

// ── status ──
test('status: cards, cardChoice, cardNotes and ownCard; no proxy process, nothing thrown', async () => {
  const cards = fakeCards(CARDS, { [C]: 'missing' });
  const s = setup([g('a1', A), g('c1', C), g('own', null, { env: ['CUDA_VISIBLE_DEVICES=1'] }), g('plain', null)], { cards });
  const st = await s.lm.status();
  assert.deepStrictEqual(st.cards, { ok: true, cards: CARDS });
  assert.strictEqual(st.cardChoice, true);
  assert.deepStrictEqual(st.cardNotes, { c1: s.lm.cardMissingText(s.lm.models.get('c1')) });
  assert.deepStrictEqual(st.ownCard, { own: '1' });
  assert.strictEqual(st.pid, null); assert.strictEqual(st.running, false);
});
test('status: one card and no choice = no field; a choice already made shows it; own lines only listed when the field shows', async () => {
  const one = fakeCards([CARDS[0]]);
  const a = await setup([g('p', null, { env: ['CUDA_VISIBLE_DEVICES=0'] })], { cards: one }).lm.status();
  assert.strictEqual(a.cardChoice, false); assert.deepStrictEqual(a.ownCard, {}); assert.deepStrictEqual(a.cardNotes, {});
  const b = await setup([g('p', A)], { cards: one }).lm.status();
  assert.strictEqual(b.cardChoice, true);
  const none = await setup([g('p', null)], { cards: fakeCards([]) }).lm.status();   // a Mac
  assert.strictEqual(none.cardChoice, false); assert.deepStrictEqual(none.cards, { ok: true, cards: [] });
});
test('status: an unknown card is a note unless the proxy lists the model ready; a failing card list does not throw', async () => {
  const cards = fakeCards(CARDS, { [A]: 'unknown' });
  const s = setup([g('a1', A)], { cards });
  assert.deepStrictEqual(Object.keys((await s.lm.status()).cardNotes), ['a1']);
  const boom = { list: async () => { throw new Error('boom'); }, status: async () => { throw new Error('boom'); }, snapshot: () => null, isUuid: gpuCards.isUuid, labelOf: gpuCards.labelOf };
  const st = await setup([g('a1', A)], { cards: boom }).lm.status();
  assert.strictEqual(st.cardChoice, true);
});

// ── the gateway ──
const { makeIsolatedInstall } = require('./helpers/isolated-install');
function standIn(status = 200) {
  const seen = [];
  const server = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { seen.push(b); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(status === 200 ? JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} }) : JSON.stringify({ error: { message: 'proxy failed' } })); }); });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen, port: server.address().port })));
}
test('gateway: a model whose card is gone is refused before a request is made (400, cardMissing), streaming too; a card-less model is untouched; a failure re-asks fresh', async () => {
  const ISO = makeIsolatedInstall('lm-cards-gw-iso-');
  const log = console.log, warn = console.warn, error = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {};
  const ok = await standIn(200), bad = await standIn(400);
  try {
    const gw = require(path.join(ISO.lib, 'gateway-client'));
    const lm = require(path.join(ISO.lib, 'local-models')).getLocalModels();
    assert.ok(lm.files.stateFile.startsWith(ISO.data), 'the isolated install, never the real data folder');
    const asked = [];
    const sentence = 'Big model can\'t start because its graphics card, Alpha 4090, isn\'t available.';
    let answer = (id, o) => (id === 'big' ? sentence : '');
    lm.cardProblem = async (id, o) => { asked.push({ id, fresh: !!(o && o.fresh) }); return answer(id, o); };
    lm.update({ port: ok.port });
    const run = (opts) => gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'local/big', noRetries: true, ...opts });
    await assert.rejects(run(), (e) => e.message === sentence && e.status === 400 && e.cardMissing === true);
    await assert.rejects(gw.chatCompletionStream([{ role: 'user', content: 'hi' }], { model: 'local/big', noRetries: true }), (e) => e.message === sentence && e.status === 400 && e.cardMissing === true);
    assert.strictEqual(ok.seen.length, 0, 'nothing was sent');
    assert.deepStrictEqual(asked.map(a => a.fresh), [false, false]);
    // a model without a card goes through
    asked.length = 0;
    const r = await gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'local/fine', noRetries: true });
    assert.strictEqual(r.choices[0].message.content, 'ok'); assert.strictEqual(ok.seen.length, 1);
    // another provider never asks
    asked.length = 0;
    try { await gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'lmstudio/x', noRetries: true }); } catch { /* no server: fine */ }
    assert.strictEqual(asked.length, 0);
    // the request fails; the card is gone by the second look: that sentence replaces the proxy's error, and nothing is retried
    lm.update({ port: bad.port }); asked.length = 0; bad.seen.length = 0;
    answer = (id, o) => (o && o.fresh ? sentence : '');
    await assert.rejects(run({ model: 'local/other' }), (e) => e.message === sentence && e.status === 400 && e.cardMissing === true);
    assert.deepStrictEqual(asked.map(a => a.fresh), [false, true]);
    assert.strictEqual(bad.seen.length, 1, 'one request, no retry');
    // the request fails and the card is fine: the proxy's error stays
    asked.length = 0; answer = () => '';
    await assert.rejects(run({ model: 'local/other' }), (e) => !e.cardMissing && /proxy failed/.test(e.message));
    // an error inside the check lets the request go on
    answer = () => { throw new Error('nvidia-smi exploded'); }; lm.update({ port: ok.port }); ok.seen.length = 0;
    assert.strictEqual((await run({ model: 'local/other' })).choices[0].message.content, 'ok'); assert.strictEqual(ok.seen.length, 1);
  } finally { console.log = log; console.warn = warn; console.error = error; ok.server.close(); bad.server.close(); }
});

// ── chips: an engine must hold code for the card (plan-chips.md) ──
const { spawnSync } = require('node:child_process');
const withChips = (...chips) => CARDS.map((c, i) => ({ ...c, chip: chips[i] === undefined ? null : chips[i] }));
const ONLY_120 = [{ kind: 'elf', arch: 120, exact: true }];                    // runs on 120 only
const FROM_86 = [{ kind: 'elf', arch: 86, exact: false }, { kind: 'elf', arch: 120, exact: true }];   // 86.x and 120
const ON_CARD = path.join(path.resolve(__dirname, '..', 'lib'), 'on-card.sh');
const cmdOf = (yaml, id) => JSON.parse(yaml.split(`  "${id}":\n`)[1].split('\n')[0].slice('    cmd: '.length));
const envOf = (yaml, id) => { const l = yaml.split(`  "${id}":\n`)[1].split('\n  "')[0].split('\n').find(x => x.startsWith('    env: ')); return l ? JSON.parse(l.slice('    env: '.length)) : null; };
const detOf = (s) => ({ llamaServer: { path: path.join(s.T, 'bin', 'llama-server') }, ninferServe: { path: path.join(s.T, 'bin', 'ninfer-serve') } });

test('programFor: llama.cpp and ninfer from the detection; a command: first word when absolute, # lines and blanks skipped, quotes stripped; else null', () => {
  const { lm } = setup([]);
  const det = { llamaServer: { path: '/x/llama-server' }, ninferServe: { path: '/x/ninfer-serve' } };
  assert.strictEqual(lm.programFor({ engine: 'llama.cpp' }, det), '/x/llama-server');
  assert.strictEqual(lm.programFor({ engine: 'ninfer' }, det), '/x/ninfer-serve');
  assert.strictEqual(lm.programFor({ engine: 'llama.cpp' }, { llamaServer: { path: null }, ninferServe: { path: null } }), null);
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: '/opt/s/serve --port ${PORT}' }, det), '/opt/s/serve');
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: '# my note\n\n  "/opt/s/serve" --port ${PORT}' }, det), '/opt/s/serve');
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: "# n\n'/opt/s/serve' x" }, det), '/opt/s/serve');
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: 'serve --port ${PORT}' }, det), null, 'not an absolute path');
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: '# only a comment' }, det), null);
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: 'FOO=1 /opt/s/serve' }, det), null);
});

test('supportOf: an entry with a card gives true / false / null; an automatic one lists supported and unsupported cards in index order; an own CUDA_VISIBLE_DEVICES line is not checked', () => {
  const cards = fakeCards([CARDS[1], CARDS[0], CARDS[2]].map((c, i) => ({ ...c, chip: [86, 120, 86][i] })));   // listed out of index order on purpose
  const s = setup([g('a1', A), g('b1', B), g('x1', null), g('o1', A, { env: ['CUDA_VISIBLE_DEVICES=0'] }), g('n1', B, { engine: 'ninfer' })], { cards, chips: fakeChips({ 'llama-server': ONLY_120, 'ninfer-serve': FROM_86 }) });
  const det = detOf(s), at = (id) => s.lm.supportOf(s.lm.models.get(id), det);
  assert.strictEqual(at('a1'), true); assert.strictEqual(at('b1'), false); assert.strictEqual(at('n1'), true);
  assert.deepStrictEqual(at('x1'), { supported: [A], unsupported: [B, C] });
  assert.strictEqual(at('o1'), null);
  // unknown code, unknown chip, no card listed: not known = null for a card, supported for an automatic entry
  const unknownCode = setup([g('a1', A), g('x1', null)], { cards, chips: fakeChips() });
  assert.strictEqual(unknownCode.lm.supportOf(unknownCode.lm.models.get('a1'), detOf(unknownCode)), null);
  assert.deepStrictEqual(unknownCode.lm.supportOf(unknownCode.lm.models.get('x1'), detOf(unknownCode)), { supported: [A, B, C], unsupported: [] });
  const noChip = setup([g('b1', B), g('x1', null)], { cards: fakeCards(withChips(120, undefined, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.strictEqual(noChip.lm.supportOf(noChip.lm.models.get('b1'), detOf(noChip)), null, 'the card chip is not known');
  assert.deepStrictEqual(noChip.lm.supportOf(noChip.lm.models.get('x1'), detOf(noChip)), { supported: [A, B], unsupported: [C] }, 'a card with an unknown chip is never hidden');
  const nothing = setup([g('b1', B), g('x1', null)], { cards: fakeCards([]), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.strictEqual(nothing.lm.supportOf(nothing.lm.models.get('b1'), detOf(nothing)), null);
  assert.deepStrictEqual(nothing.lm.supportOf(nothing.lm.models.get('x1'), detOf(nothing)), { supported: [], unsupported: [] });
  assert.deepStrictEqual(nothing.chips.calls.sync, [], 'with no listed card no program is looked into');
});

test('renderConfig: two supported cards and a card with unknown chips leave the config byte for byte as without chips', () => {
  const entries = [g('a1', A, { env: ['FOO=bar'] }), g('x1', null), g('b1', B), { id: 'n1', engine: 'ninfer', path: '/q.ninfer' }, { id: 'c1', engine: 'command', cmd: '/opt/s/serve --port ${PORT}', gpu: A, gpuName: 'Alpha' }];
  const plain = setup(entries, { cards: fakeCards(CARDS) });
  const both = setup(entries, { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': FROM_86, 'ninfer-serve': FROM_86 }) });
  const unknown = setup(entries, { cards: fakeCards(withChips(120, null, 86)), chips: fakeChips({ 'llama-server': ONLY_120, 'ninfer-serve': ONLY_120 }) });
  const norm = (s) => s.lm.renderConfig().yaml.split(s.T).join('@T@').split(s.T).join('@T@');
  assert.strictEqual(norm(both), norm(plain));
  assert.ok(norm(plain).includes('cards: "(a1 | c1) & (b1)"'), 'the set is there');
  // a card with an unknown chip next to a supported one: nothing hidden, nothing added to the automatic entry
  const u = setup([g('x1', null), g('a1', A)], { cards: fakeCards(withChips(120, null, 120)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.strictEqual(envOf(u.lm.renderConfig().yaml, 'x1'), null);
  const v = setup([g('x1', null)], { cards: fakeCards(withChips(120, null, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.deepStrictEqual(envOf(v.lm.renderConfig().yaml, 'x1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A},${B}`], 'the unknown card is never hidden');
  assert.strictEqual(unknown.lm.renderConfig().problems.length, 0);
});

test('renderConfig: an entry on an unsupported card is only the guard with "-" (exit 78, the sentence), keeps its env, stays in the set; its neighbours are untouched', () => {
  const s = setup([g('a1', A), g('b1', B), g('b2', B)], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  const y = s.lm.renderConfig().yaml;
  const sentence = s.lm.unsupportedText(s.lm.models.get('b1'));
  assert.strictEqual(sentence, `B1 can't run on ${s.lm.models.get('b1').gpuName} because the installed local engine wasn't built for that card, so ask your Maestro to update the local engine.`);
  assert.ok(cmdOf(y, 'b1').startsWith(`/bin/sh ${ON_CARD} - '${sentence.replace(/'/g, `'\\''`)}' `));
  assert.ok(cmdOf(y, 'b1').includes('${PORT}'), 'llama-swap refuses the whole file when a cmd lacks the port');
  const r = spawnSync('/bin/sh', ['-c', cmdOf(y, 'b1')], { encoding: 'utf8', env: { PATH: '/nonexistent' } });
  assert.strictEqual(r.status, 78); assert.strictEqual(r.stderr, sentence + '\n');
  assert.deepStrictEqual(envOf(y, 'b1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', 'CUDA_VISIBLE_DEVICES=' + B]);
  assert.match(y, /cards: "\(a1\) & \(b1 \| b2\)"/, 'stays in the set (see the comment in renderConfig)');
  assert.ok(cmdOf(y, 'a1').includes(' ' + A + ' ') && cmdOf(y, 'a1').includes('llama-server --host'), 'a supported card is guarded as before');
  // the other engines say it in their words
  const n = setup([{ id: 'n1', engine: 'ninfer', path: '/q.ninfer', gpu: B, gpuName: 'Beta 3090' }], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'ninfer-serve': ONLY_120 }) });
  assert.strictEqual(cmdOf(n.lm.renderConfig().yaml, 'n1').split(' ').slice(2, 3)[0], '-');
  assert.strictEqual(n.lm.unsupportedText(n.lm.models.get('n1')), "n1 can't run on Beta 3090 because its engine wasn't built for that card, so it needs a build made for that card.");
});

test('renderConfig: a command entry on an unsupported card still starts (the usual guard), only a warning', () => {
  const s = setup([{ id: 'c1', engine: 'command', cmd: '# note\n/opt/s/serve --port ${PORT}', gpu: B, gpuName: 'Beta 3090' }], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ serve: ONLY_120 }) });
  const cmd = cmdOf(s.lm.renderConfig().yaml, 'c1');
  assert.ok(cmd.includes(' ' + B + ' ') && !/ - /.test(cmd.split('\n')[0]) && cmd.endsWith('/opt/s/serve --port ${PORT}'), cmd);
  assert.strictEqual(s.lm.cardWarning('c1'), "c1 can't run on Beta 3090 because its engine wasn't built for that card, so it needs a build made for that card.");
  assert.strictEqual(s.lm.cardWarning(s.lm.models.get('c1')), s.lm.cardWarning('c1'));
});

test('renderConfig: an automatic entry sees only the supported cards when some, not all, are unsupported; an own line, a command entry and a disabled one add nothing', () => {
  const s = setup([g('x1', null), { id: 'n1', engine: 'ninfer', path: '/q.ninfer' }, g('own', null, { env: ['CUDA_VISIBLE_DEVICES=1'] }), g('x2', null, { env: ['CUDA_DEVICE_ORDER=FASTEST_FIRST'] }), { id: 'c1', engine: 'command', cmd: '/opt/s/serve ${PORT}' }],
    { cards: fakeCards(withChips(120, 86, 120)), chips: fakeChips({ 'llama-server': ONLY_120, 'ninfer-serve': ONLY_120 }) });
  const y = s.lm.renderConfig().yaml;
  assert.deepStrictEqual(envOf(y, 'x1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A},${C}`]);
  assert.deepStrictEqual(envOf(y, 'n1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A},${C}`]);
  assert.deepStrictEqual(envOf(y, 'x2'), ['CUDA_DEVICE_ORDER=FASTEST_FIRST', `CUDA_VISIBLE_DEVICES=${A},${C}`], "the entry's own CUDA_DEVICE_ORDER stays");
  assert.deepStrictEqual(envOf(y, 'own'), ['CUDA_VISIBLE_DEVICES=1']);
  assert.strictEqual(envOf(y, 'c1'), null);
  assert.strictEqual(routing(y), null, 'an automatic entry is in no set');
});

test('renderConfig: no supported card at all: automatic llama.cpp with layers on a card is refused with the guard; ngl 0 and ninfer start as today', () => {
  const s = setup([g('x1', null), g('cpu', null, { ngl: 0 }), { id: 'n1', engine: 'ninfer', path: '/q.ninfer' }], { cards: fakeCards(withChips(86, 86, 75)), chips: fakeChips({ 'llama-server': ONLY_120, 'ninfer-serve': ONLY_120 }) });
  const y = s.lm.renderConfig().yaml;
  const text = "X1 can't start because the installed local engine wasn't built for any graphics card in this computer, so ask your Maestro to update the local engine.";
  assert.strictEqual(s.lm.unsupportedText(s.lm.models.get('x1')), text);
  assert.ok(cmdOf(y, 'x1').startsWith(`/bin/sh ${ON_CARD} - '${text.replace(/'/g, `'\\''`)}' `));
  assert.ok(cmdOf(y, 'x1').includes('${PORT}'), 'llama-swap refuses the whole file when a cmd lacks the port');
  assert.ok(cmdOf(y, 'cpu').includes('llama-server --host') && envOf(y, 'cpu') === null);
  assert.ok(cmdOf(y, 'n1').includes('ninfer-serve') && envOf(y, 'n1') === null);
});

test('cardProblem: the missing card first, then the unsupported one; command entries stay ""; automatic entries only use what is known (no process, no waiting)', async () => {
  const cards = fakeCards(withChips(120, 86, 86), { [C]: 'missing' });
  const chips = fakeChips({ 'llama-server': ONLY_120 });
  const s = setup([g('onB', B), g('onC', C), g('onA', A), g('auto', null), { id: 'cmd', engine: 'command', cmd: '/opt/s/serve ${PORT}', gpu: B, gpuName: 'Beta 3090' }, { ...g('own', B), env: ['CUDA_VISIBLE_DEVICES=1'] }], { cards, chips });
  assert.strictEqual(await s.lm.cardProblem('onB'), s.lm.unsupportedText(s.lm.models.get('onB')));
  assert.strictEqual(await s.lm.cardProblem('onC'), s.lm.cardMissingText(s.lm.models.get('onC')), 'the card is gone: that sentence, not the other');
  assert.strictEqual(await s.lm.cardProblem('onA'), '');
  assert.strictEqual(await s.lm.cardProblem('cmd'), '');
  assert.strictEqual(await s.lm.cardProblem('own'), '');
  assert.strictEqual(await s.lm.cardProblem('auto'), '', 'one card is supported');
  const callsBefore = cards.calls.list + cards.calls.status.length; chips.calls.async.length = 0;
  const only86 = setup([g('auto', null)], { cards: fakeCards(withChips(86, 86, 86)), chips });
  assert.strictEqual(await only86.lm.cardProblem('local/auto'), only86.lm.unsupportedText(only86.lm.models.get('auto')));
  assert.strictEqual(only86.cards.calls.list, 0, 'the snapshot is used: no list, no status'); assert.deepStrictEqual(chips.calls.async, []);
  assert.strictEqual(cards.calls.list + cards.calls.status.length, callsBefore);
  // no card listed (a Mac, or no nvidia-smi): an automatic entry costs nothing, not even a look at the program
  const mac = setup([g('auto', null)], { cards: fakeCards([]), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.strictEqual(await mac.lm.cardProblem('auto'), ''); assert.deepStrictEqual(mac.chips.calls.sync, []);
});

test('prepareCards: lists the cards and reads the code of the programs enabled entries use; nothing at all on a Mac; never throws', async () => {
  const s = setup([g('a1', A), { id: 'n1', engine: 'ninfer', path: '/q.ninfer', enabled: false }, { id: 'c1', engine: 'command', cmd: '/opt/s/serve ${PORT}' }, { id: 'c2', engine: 'command', cmd: 'serve ${PORT}' }], { cards: fakeCards(withChips(120, 86, 86)) });
  await s.lm.prepareCards();
  assert.strictEqual(s.cards.calls.list, 1);
  assert.deepStrictEqual(s.chips.calls.async.sort(), [path.join(s.T, 'bin', 'llama-server'), '/opt/s/serve'].sort(), 'no disabled entry, no relative command');
  const mac = createLocalModels({ dataDir: path.join(s.T, 'data'), home: path.join(s.T, 'home'), platform: 'darwin', log: () => {}, cards: fakeCards(withChips(120)), chips: fakeChips() });
  const st = fs.statSync; let reads = 0; fs.statSync = (...a) => { reads++; return st(...a); };
  try { await mac.prepareCards(); } finally { fs.statSync = st; }
  assert.strictEqual(reads, 0, 'no file looked at'); assert.strictEqual(mac.state().models.length, 4);
  const bad = createLocalModels({ dataDir: path.join(s.T, 'data'), home: path.join(s.T, 'home'), log: () => {}, cards: { list: async () => { throw new Error('x'); }, snapshot: () => null }, chips: { chipsOf: async () => { throw new Error('y'); }, chipsOfSync: () => { throw new Error('z'); }, runsOn: () => { throw new Error('w'); } } });
  await bad.prepareCards(); assert.match(await bad.cardProblem('a1'), /can't start/);
  assert.doesNotThrow(() => bad.renderConfig());
});

test('apply, status and start ask for the cards and the code first; apply still rejects when the config cannot be written; applyNow stays synchronous', async () => {
  const s = setup([g('a1', A), g('x1', null)], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.strictEqual(typeof s.lm.applyNow().then, 'undefined', 'applyNow answers at once');
  const n0 = s.cards.calls.list;
  const r = await s.lm.apply({ force: true });
  assert.ok(s.cards.calls.list > n0 && s.chips.calls.async.length > 0, 'apply asked first');
  assert.match(s.cfg(), /CUDA_VISIBLE_DEVICES=GPU-aaaaaaaa/, 'and wrote with what it learned');
  assert.strictEqual(r.running, false);
  s.chips.calls.async.length = 0; const n1 = s.cards.calls.list;
  await s.lm.status();
  assert.ok(s.cards.calls.list > n1 && s.chips.calls.async.length > 0, 'status asked first');
  // start(): before its early return (the proxy "runs": this very process is its pid, and a file stands in for the program)
  fs.mkdirSync(s.lm.files.dir, { recursive: true }); fs.mkdirSync(path.join(s.lm.files.dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(s.lm.files.dir, 'bin', 'llama-swap'), ''); fs.writeFileSync(s.lm.files.pidFile, String(process.pid));
  s.chips.calls.async.length = 0; const n2 = s.cards.calls.list;
  assert.strictEqual((await s.lm.start()).note, 'already running');
  assert.ok(s.cards.calls.list > n2 && s.chips.calls.async.length > 0, 'start asked first, even though it returns early');
  // a throw from writeConfig still reaches the caller of apply, as a rejection
  const broken = setup([g('a1', A)]);
  fs.writeFileSync(path.join(broken.T, 'data', 'local-models'), 'a file where the folder should be');
  await assert.rejects(broken.lm.apply(), /EEXIST|ENOTDIR|not a directory|exists/i);
  assert.throws(() => broken.lm.applyNow(), /EEXIST|ENOTDIR|not a directory|exists/i);
});

test('status: cardNotes also carry the unsupported sentences and the warnings of command entries; a missing card note wins', async () => {
  const cards = fakeCards(withChips(120, 86, 86), { [C]: 'missing' });
  const s = setup([g('onB', B), g('onC', C), g('onA', A), { id: 'cmd', engine: 'command', cmd: '/opt/s/serve ${PORT}', gpu: B, gpuName: 'Beta 3090' }, g('auto', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120, serve: ONLY_120 }) });
  const st = await s.lm.status();
  assert.deepStrictEqual(Object.keys(st.cardNotes).sort(), ['cmd', 'onB', 'onC']);
  assert.strictEqual(st.cardNotes.onB, s.lm.unsupportedText(s.lm.models.get('onB')));
  assert.strictEqual(st.cardNotes.onC, s.lm.cardMissingText(s.lm.models.get('onC')));
  assert.strictEqual(st.cardNotes.cmd, s.lm.cardWarning('cmd'));
  const none = setup([g('auto', null), g('cpu', null, { ngl: 0 })], { cards: fakeCards(withChips(86, 86, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  assert.deepStrictEqual(Object.keys((await none.lm.status()).cardNotes), ['auto']);
});

test('the build: two or more different chips add the architecture list, one or none leave the command as it is; a CUDA build only', async () => {
  const s = setup([]);
  const base = s.lm.llamaCppBuildPart(s.T);
  const same = (opts) => assert.deepStrictEqual(s.lm.llamaCppBuildPart(s.T, opts), base);
  same(undefined); same({}); same({ chips: [] }); same({ chips: [86] }); same({ chips: [86, 86] });
  assert.strictEqual(s.lm.llamaCppBuildCommand(), s.lm.llamaCppBuildCommand({ chips: [120] }));
  if (base.cuda) {
    const part = s.lm.llamaCppBuildPart(s.T, { chips: [120, 86, 86, 61, 90] });
    assert.ok(part.steps[0].includes(" -DCMAKE_CUDA_ARCHITECTURES='61-real;86-real;90a-real;120a-real' -DLLAMA_CURL=OFF"), part.steps[0]);
    assert.deepStrictEqual(part.steps.slice(1), base.steps.slice(1)); assert.strictEqual(part.env, base.env);
    assert.ok(s.lm.llamaCppBuildCommand({ chips: [86, 120] }).includes("-DCMAKE_CUDA_ARCHITECTURES='86-real;120a-real'"));
  }
  const mac = createLocalModels({ dataDir: path.join(s.T, 'data'), platform: 'darwin', log: () => {}, cards: fakeCards(withChips(86, 120)), chips: fakeChips() });
  assert.strictEqual(mac.llamaCppBuildPart(s.T, { chips: [86, 120] }), null);
  assert.ok(!mac.llamaCppBuildCommand({ chips: [86, 120] }).includes('ARCHITECTURES'));
  assert.deepStrictEqual(await mac.buildChips(), []);
});

test('buildChips: the chips of all listed cards plus the code in the present build, ascending, for a CUDA build only', async () => {
  const s = setup([], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': [{ kind: 'elf', arch: 120, exact: true }, { kind: 'elf', arch: 75, exact: false }, { kind: 'ptx', arch: 75, exact: false }] }) });
  const base = s.lm.llamaCppBuildPart(s.T);
  if (!base.cuda) { assert.deepStrictEqual(await s.lm.buildChips(), [], 'no nvcc here'); return; }
  assert.deepStrictEqual(await s.lm.buildChips(), [86, 120], 'no build yet: the cards only');
  fs.mkdirSync(path.join(s.lm.files.llamaCppDir, 'build', 'bin'), { recursive: true }); fs.writeFileSync(path.join(s.lm.files.llamaCppDir, 'build', 'bin', 'llama-server'), '');
  assert.deepStrictEqual(await s.lm.buildChips(), [75, 86, 120], 'an unplugged card stays covered by what the build held');
  const down = setup([], { cards: { ...fakeCards([]), list: async () => { throw new Error('x'); } }, chips: fakeChips() });
  assert.deepStrictEqual(await down.lm.buildChips(), []);
});

test('gateway: an unsupported card refuses through cardProblem like a missing card (400, cardMissing), nothing sent', async () => {
  const ISO = makeIsolatedInstall('lm-cards-gw-chips-');
  const log = console.log, warn = console.warn, error = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {};
  const ok = await standIn(200);
  try {
    const gw = require(path.join(ISO.lib, 'gateway-client'));
    const lmMod = require(path.join(ISO.lib, 'local-models'));
    const lm = lmMod.getLocalModels();
    assert.ok(lm.files.stateFile.startsWith(ISO.data), 'the isolated install, never the real data folder');
    // the install's own manager, with injected cards and chips: the real cardProblem answers
    const T = tmp('lm-cards-gw-prog-'); fs.writeFileSync(path.join(T, 'llama-server'), '');
    const injected = lmMod.createLocalModels({ dataDir: path.join(ISO.data), log: () => {}, cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': ONLY_120 }) });
    injected.update({ port: ok.port, enabled: true, llamaServer: path.join(T, 'llama-server') });
    injected.models.upsert({ id: 'big', name: 'Big', path: '/m/big.gguf', gpu: B, gpuName: 'Beta 3090' });
    injected.models.upsert({ id: 'fine', name: 'Fine', path: '/m/fine.gguf', gpu: A, gpuName: 'Alpha 4090' });
    lm.cardProblem = injected.cardProblem; lm.update({ port: ok.port });
    const sentence = "Big can't run on Beta 3090 because the installed local engine wasn't built for that card, so ask your Maestro to update the local engine.";
    await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'local/big', noRetries: true }), (e) => e.message === sentence && e.status === 400 && e.cardMissing === true);
    assert.strictEqual(ok.seen.length, 0, 'nothing was sent');
    assert.strictEqual((await gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: 'local/fine', noRetries: true })).choices[0].message.content, 'ok');
  } finally { console.log = log; console.warn = warn; console.error = error; ok.server.close(); }
});

test('buildChips also covers the chips of the engine in use when an engine update built it, not those of a build from elsewhere', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'local-models.js'), 'utf8');
  const body = src.slice(src.indexOf('async function buildChips'), src.indexOf('function cudaArchList'));
  assert.match(body, /llamaServerPath\(\)\.path/);
  assert.match(body, /startsWith\(dir \+ path\.sep\)/);
});
test('component watch: a rebuilt release (-rN) is the install\'s own build', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'component-watch.js'), 'utf8');
  const re = new RegExp(/\/(\[\\\\\/\]llama.+?llama-server\$)\/\.test/.exec(src)[1]);
  assert.ok(re.test('/x/llama.cpp-b12000/build/bin/llama-server') && re.test('/x/llama.cpp-b12000-r2/build/bin/llama-server'));
  assert.ok(!re.test('/x/llama.cpp-b12000-old/build/bin/llama-server'));
});

test('status asks every chosen card once and at the same time, however many models use it', async () => {
  const dataDir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'cards-status-'));
  let asked = 0, now = 0, most = 0;
  const A = 'GPU-11111111-2222-3333-4444-555555555555', B = 'GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const cards = { list: async () => ({ ok: false, cards: [] }), snapshot: () => null, status: async () => { asked++; most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 20)); now--; return 'unknown'; } };
  const lm = require('../lib/local-models').createLocalModels({ dataDir, home: dataDir, log: () => {}, cards });
  for (const [id, gpu] of [['a1', A], ['a2', A], ['b1', B], ['b2', B]]) lm.models.upsert({ id, engine: 'llama.cpp', path: '/m/x.gguf', gpu, gpuName: 'Card' });
  const st = await lm.status();
  assert.strictEqual(asked, 2); assert.strictEqual(most, 2);
  assert.strictEqual(Object.keys(st.cardNotes).length, 4);
});
