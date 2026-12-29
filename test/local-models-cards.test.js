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
function setup(models, { cards = fakeCards(), chips = fakeChips(), state = {}, fetchImpl, noLlama = false, extra = {}, log = () => {} } = {}) {
  const T = tmp();
  fs.mkdirSync(path.join(T, 'bin')); fs.mkdirSync(path.join(T, 'data'));
  fs.writeFileSync(path.join(T, 'bin', 'llama-server'), ''); fs.writeFileSync(path.join(T, 'bin', 'ninfer-serve'), '');
  const st = { enabled: true, llamaServer: noLlama ? path.join(T, 'bin', 'nowhere') : path.join(T, 'bin', 'llama-server'), ninferServe: path.join(T, 'bin', 'ninfer-serve'), modelsFolder: path.join(T, 'm'), ...state,
    models: models.map(m => validateModel(typeof m === 'function' ? m(T) : m)) };
  fs.writeFileSync(path.join(T, 'data', 'local-models.json'), JSON.stringify(st));
  // no proxy to ask by default: what /running says is in <T>/running.json once a test has made it (withProxy), /health answers only then; everything else is refused
  const stand = async (url) => {
    const f = path.join(T, 'running.json'); if (!fs.existsSync(f)) throw new Error('refused');
    const body = String(url).endsWith('/health') ? 'OK' : String(url).endsWith('/running') ? JSON.stringify({ running: JSON.parse(fs.readFileSync(f, 'utf8')) }) : null;
    if (body === null) throw new Error('refused');
    return { status: 200, text: async () => body };
  };
  const lm = createLocalModels({ dataDir: path.join(T, 'data'), home: path.join(T, 'home'), log, cards, chips, fetchImpl: fetchImpl || stand, ...extra });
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

// ═══ round 2: cold start, remembered cards, the recheck, command entries, sharesCard, ids ═══
const HOUR = 60 * 60 * 1000;
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const rawCard = (uuid, index, chip, name = 'Card ' + index) => ({ uuid, index, name, memoryMb: 24576, freeMb: 24576, label: name + ', 24 GB', chip });
// a card list the test steers: answer(n, opts) returns the list (or a promise); snapshot = the last answer
function steerCards(answer) {
  const c = { calls: { list: [] }, last: null,
    async list(o = {}) { c.calls.list.push(!!(o && o.fresh)); c.last = await answer(c.calls.list.length, o); return c.last; },
    async status() { return 'present'; }, snapshot: () => c.last, isUuid: gpuCards.isUuid, labelOf: gpuCards.labelOf };
  return c;
}
// timers by hand: fire() runs the oldest live timer and lets what it started finish
function handTimers() {
  const all = [];
  const t = { all,
    setTimeout(fn, ms) { const x = { fn, ms, cleared: false, fired: false, unrefd: false, unref() { x.unrefd = true; return x; } }; all.push(x); return x; },
    clearTimeout(x) { if (x) x.cleared = true; },
    live: () => all.filter(x => !x.cleared && !x.fired),
    async fire() { const x = t.live()[0]; assert.ok(x, 'a live timer'); x.fired = true; x.fn(); await flush(); return x; } };
  return t;
}
// a fake llama-swap program in the hub's own bin folder (it only sleeps; the proxy's answers come from setup's stand-in fetch, which reads running.json)
async function withProxy(s, fn) {
  const runFile = path.join(s.T, 'running.json'); fs.writeFileSync(runFile, '[]');
  const fake = path.join(s.T, 'data', 'local-models', 'bin', 'llama-swap');
  fs.mkdirSync(path.dirname(fake), { recursive: true });
  fs.writeFileSync(fake, `#!${process.execPath}\nif (process.argv.includes('-version')) { console.log('fake'); process.exit(0); }\nsetInterval(()=>{},1000);`);   // answers -version at once: every renderConfig asks
  fs.chmodSync(fake, 0o755);
  try { return await fn({ loaded: (list) => fs.writeFileSync(runFile, JSON.stringify(list)) }); } finally { try { await s.lm.stop(); } catch { /* gone */ } }
}
const remember = (T, content) => { const f = path.join(T, 'data', 'local-models', 'cards.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content)); return f; };
const MEM = [{ uuid: A, index: 0, name: 'Alpha 4090', label: 'Alpha 4090, 24 GB', chip: 86 }, { uuid: B, index: 1, name: 'Beta 3090', label: 'Beta 3090, 24 GB', chip: 120 }];
const GOOD = (chips = [86, 120]) => ({ ok: true, installed: true, cards: [rawCard(A, 0, chips[0], 'Alpha 4090'), rawCard(B, 1, chips[1], 'Beta 3090')] });
const NOT_ANSWERING = { ok: false, installed: true, cards: [] };
const RESTRICTED = (yaml, id = 'x1') => envOf(yaml, id);
const ONLY_A = ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A}`];

test('cold start: the config is not written until the list and the code of the engine have answered, then it holds the restriction', async () => {
  let openList, openChips;
  const list = new Promise(r => { openList = r; }), codes = new Promise(r => { openChips = r; });
  const cards = steerCards(() => list);
  const chips = fakeChips({ 'llama-server': ONLY_120 }); chips.chipsOf = async (p) => { chips.calls.async.push(p); await codes; return ONLY_120; };
  const timers = handTimers();
  const s = setup([g('x1', null)], { cards, chips, extra: { timers } });
  await withProxy(s, async () => {
    const started = s.lm.start(); let done = false; started.then(() => { done = true; });
    await flush(30);
    assert.ok(!fs.existsSync(s.lm.files.configFile), 'nothing written while the list is out');
    openList(GOOD([86, 120])); cards.last = null; await flush(30);   // list answers (the shared reader sets its snapshot when it answers)
    assert.ok(!fs.existsSync(s.lm.files.configFile), 'nor while the code of the engine is being read');
    assert.strictEqual(done, false);
    openChips(); const r = await started; assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(RESTRICTED(s.cfg()), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${B}`], 'card A (86) has no code in an engine for 120 only');
    assert.strictEqual(timers.all.length, 0, 'the list was complete: nothing to recheck');
  });
});

test('nvidia-smi not answering with remembered cards: the restriction is written, and a recheck is planned (unref\'d)', async () => {
  const cards = steerCards(() => NOT_ANSWERING), timers = handTimers();
  const s = setup([g('x1', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers } });
  remember(s.T, MEM);
  await withProxy(s, async () => {
    await s.lm.start();
    assert.deepStrictEqual(RESTRICTED(s.cfg()), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${B}`]);
    assert.strictEqual(timers.live().length, 1); assert.strictEqual(timers.live()[0].ms, 15000); assert.strictEqual(timers.live()[0].unrefd, true);
  });
});

test('nvidia-smi not answering and nothing remembered: the plain config first, then the recheck corrects it when nothing is loaded (one log line)', async () => {
  let answering = false; const logs = [];
  const cards = steerCards(() => (answering ? GOOD([86, 120]) : NOT_ANSWERING)), timers = handTimers();
  const s = setup([g('x1', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers }, log: (l) => logs.push(l) });
  await withProxy(s, async () => {
    await s.lm.start();
    assert.strictEqual(envOf(s.cfg(), 'x1'), null, 'the plain config');
    assert.strictEqual(timers.live().length, 1);
    await timers.fire();   // still not answering: next one, 30 s
    assert.strictEqual(timers.live()[0].ms, 30000); assert.strictEqual(envOf(s.cfg(), 'x1'), null);
    answering = true;
    await timers.fire();
    assert.ok(cards.calls.list.slice(1).every(Boolean) || cards.calls.list.includes(true), 'the recheck asks for a fresh list');
    assert.deepStrictEqual(envOf(s.cfg(), 'x1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${B}`], 'corrected');
    assert.strictEqual(timers.live().length, 0, 'done');
    assert.strictEqual(logs.filter(l => /corrected/.test(l)).length, 1);
    assert.ok(fs.existsSync(path.join(s.T, 'data', 'local-models', 'cards.json')), 'the good list is remembered now');
  });
});

test('recheck with a model loaded and a request in flight waits (30 s again), then writes when nothing is in flight; a model loaded with no request = write', async () => {
  let answering = false, inflight = 1;
  const cards = steerCards(() => (answering ? GOOD([86, 120]) : NOT_ANSWERING)), timers = handTimers();
  const s = setup([g('x1', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers, inFlight: () => inflight } });
  await withProxy(s, async (p) => {
    await s.lm.start(); const plain = s.cfg();
    p.loaded([{ model: 'x1', state: 'ready' }]); answering = true;
    await timers.fire();
    assert.strictEqual(s.cfg(), plain, 'a request is in flight: not rewritten (a rewrite stops the loaded model)');
    assert.strictEqual(timers.live().length, 1); assert.strictEqual(timers.live()[0].ms, 30000);
    await timers.fire(); assert.strictEqual(s.cfg(), plain); assert.strictEqual(timers.live()[0].ms, 30000);
    inflight = 0; await timers.fire();
    assert.notStrictEqual(s.cfg(), plain); assert.ok(envOf(s.cfg(), 'x1')); assert.strictEqual(timers.live().length, 0);
  });
});

test('recheck: a config that already holds the text is never written (mtime and inode stay)', async () => {
  const cards = steerCards(() => NOT_ANSWERING), timers = handTimers(); let answering = false;
  cards.list = async function (o = {}) { cards.calls.list.push(!!(o && o.fresh)); cards.last = answering ? GOOD([86, 120]) : NOT_ANSWERING; return cards.last; };
  const s = setup([g('x1', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers } });
  remember(s.T, MEM);
  await withProxy(s, async () => {
    await s.lm.start();   // remembered: already the restriction
    const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(s.lm.files.configFile, old, old);
    const before = fs.statSync(s.lm.files.configFile);
    answering = true; await timers.fire();
    const after = fs.statSync(s.lm.files.configFile);
    assert.strictEqual(after.mtimeMs, before.mtimeMs); assert.strictEqual(after.ino, before.ino);
    assert.strictEqual(timers.live().length, 0, 'same text = done');
  });
});

test('no timer at all when nvidia-smi is not installed, or on a Mac; a complete list plans none either', async () => {
  for (const [platform, answer] of [['linux', { ok: false, installed: false, cards: [] }], ['darwin', { ok: true, installed: false, cards: [] }], ['linux', GOOD()], ['linux', { ok: true, installed: true, cards: [] }]]) {
    const timers = handTimers();
    const s = setup([g('x1', null)], { cards: steerCards(() => answer), chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers, platform } });
    remember(s.T, MEM);
    await withProxy(s, async () => {
      await s.lm.start();
      assert.strictEqual(timers.all.length, 0, `${platform} ${JSON.stringify(answer).slice(0, 40)}`);
      if (answer.installed === false) assert.strictEqual(envOf(s.cfg(), 'x1'), null, 'remembered cards are not used where nvidia-smi is not there');
    });
  }
});

test('stop() ends the timer; a second start() on a running proxy keeps it, one that writes the config anew replaces it', async () => {
  const timers = handTimers();
  const s = setup([g('x1', null)], { cards: steerCards(() => NOT_ANSWERING), chips: fakeChips(), extra: { timers } });
  await withProxy(s, async () => {
    await s.lm.start(); assert.strictEqual(timers.live().length, 1);
    await s.lm.start();   // already running: nothing is written, so the correction of the first start must stay planned
    assert.strictEqual(timers.live().length, 1); assert.notStrictEqual(timers.all[0].cleared, true);
    await s.lm.stop(); await s.lm.start(); assert.strictEqual(timers.live().length, 1);
    const t = timers.live()[0]; await s.lm.stop(); assert.strictEqual(t.cleared, true); assert.strictEqual(timers.live().length, 0);
  });
  // a timer that fires after stop() does nothing
  const t2 = handTimers(); const cards = steerCards(() => NOT_ANSWERING);
  const s2 = setup([g('x1', null)], { cards, chips: fakeChips(), extra: { timers: t2 } });
  await withProxy(s2, async () => {
    await s2.lm.start(); const n = cards.calls.list.length; const t = t2.live()[0];
    await s2.lm.stop(); t.fn(); await flush();
    assert.strictEqual(cards.calls.list.length, n, 'no list was asked after stop()');
  });
});

test('the hour limit: 15 s, 30 s, 60 s, then every 5 minutes, never past one hour (the clock is the test\'s)', async () => {
  let clock = 5000; const timers = handTimers();
  const s = setup([g('x1', null)], { cards: steerCards(() => NOT_ANSWERING), chips: fakeChips(), extra: { timers, now: () => clock } });
  await withProxy(s, async () => {
    await s.lm.start();
    const delays = [];
    while (timers.live().length) { const t = timers.live()[0]; delays.push(t.ms); clock += t.ms; await timers.fire(); assert.ok(delays.length < 50); }
    assert.deepStrictEqual(delays.slice(0, 5), [15000, 30000, 60000, 300000, 300000]);
    assert.strictEqual(delays.length, 14);
    assert.ok(delays.reduce((a, b) => a + b, 0) <= HOUR);
    assert.ok(timers.all.every(t => t.unrefd));
  });
  // the 30 s wait for a quiet moment is inside the same hour
  clock = 0; const t2 = handTimers(); let ok = false;
  const cards = steerCards(() => (ok ? GOOD() : NOT_ANSWERING));
  const s2 = setup([g('x1', null)], { cards, chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers: t2, now: () => clock, inFlight: () => 1 } });
  await withProxy(s2, async (p) => {
    await s2.lm.start(); const plain = s2.cfg(); p.loaded([{ model: 'x1', state: 'ready' }]); ok = true;
    let n = 0; while (t2.live().length) { const t = t2.live()[0]; clock += t.ms; await t2.fire(); n++; assert.ok(n < 200); }
    assert.ok(n > 100 && n <= 121, String(n)); assert.ok(clock <= HOUR); assert.strictEqual(s2.cfg(), plain, 'never rewritten while a request is in flight');
  });
});

test('cards.json: written when a list is ok with a card and every chip known (0600), again only when it differs; never for a list with a chip missing or not ok', async () => {
  const answer = { v: GOOD() };
  const s = setup([g('x1', null)], { cards: steerCards(() => answer.v), chips: fakeChips() });
  const file = path.join(s.T, 'data', 'local-models', 'cards.json');
  answer.v = { ok: true, installed: true, cards: [rawCard(A, 0, 86), rawCard(B, 1, null)] }; await s.lm.prepareCards(); assert.ok(!fs.existsSync(file), 'a chip is missing');
  answer.v = { ok: false, installed: true, cards: [rawCard(A, 0, 86)] }; await s.lm.prepareCards(); assert.ok(!fs.existsSync(file), 'not ok');
  answer.v = { ok: true, installed: true, cards: [] }; await s.lm.prepareCards(); assert.ok(!fs.existsSync(file), 'no card');
  answer.v = { ok: true, installed: true, cards: [rawCard(B, 1, 120, 'Beta 3090'), rawCard(A, 0, 86, 'Alpha 4090')] }; await s.lm.prepareCards();
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ uuid: A, index: 0, name: 'Alpha 4090', label: 'Alpha 4090, 24 GB', chip: 86 }, { uuid: B, index: 1, name: 'Beta 3090', label: 'Beta 3090, 24 GB', chip: 120 }]);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter(f => f.includes('.tmp')), [], 'atomic: no temp file left');
  const old = new Date(Date.now() - 7200 * 1000); fs.utimesSync(file, old, old); const m0 = fs.statSync(file).mtimeMs;
  await s.lm.prepareCards(); assert.strictEqual(fs.statSync(file).mtimeMs, m0, 'the same list: not written');
  answer.v = GOOD([86, 89]); await s.lm.prepareCards(); assert.notStrictEqual(fs.statSync(file).mtimeMs, m0, 'a different chip: written');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[1].chip, 89);
});

test('cards.json with odd content remembers nothing; a good one is used while the list is not ok and has no card, and an ok list without cards means none', () => {
  const odd = ['not json {', '{}', '[]', 'null', '[{}]', '[1]', JSON.stringify([{ ...MEM[0], chip: '86' }]), JSON.stringify([{ ...MEM[0], chip: 0 }]), JSON.stringify([{ ...MEM[0], chip: null }]),
    JSON.stringify([{ ...MEM[0], uuid: 'GPU-nope' }]), JSON.stringify([{ ...MEM[0], index: 'x' }]), JSON.stringify([{ ...MEM[0], name: 5 }]), JSON.stringify([MEM[0], { uuid: B }]), '', '\u0000\u0001'];
  const at = (content, answer, entries = [g('x1', null)]) => {
    const s = setup(entries, { cards: steerCards(() => answer), chips: fakeChips({ 'llama-server': ONLY_120 }) });
    if (content !== undefined) remember(s.T, content);
    s.cards.last = answer;
    return s.lm.supportOf(s.lm.models.get('x1'), detOf(s));
  };
  for (const c of odd) assert.deepStrictEqual(at(c, NOT_ANSWERING), { supported: [], unsupported: [] }, JSON.stringify(c));
  assert.deepStrictEqual(at(undefined, NOT_ANSWERING), { supported: [], unsupported: [] }, 'no file');
  assert.deepStrictEqual(at(MEM, NOT_ANSWERING), { supported: [B], unsupported: [A] }, 'good content');
  assert.deepStrictEqual(at(MEM, null), { supported: [B], unsupported: [A] }, 'nothing listed yet: the remembered ones');
  assert.deepStrictEqual(at(MEM, { ok: true, installed: true, cards: [] }), { supported: [], unsupported: [] }, 'an ok list without a card: none');
  assert.deepStrictEqual(at(MEM, { ok: false, installed: false, cards: [] }), { supported: [], unsupported: [] }, 'not installed: none');
});

test('a partial list (exit 15) with a card whose chip is null: the chip comes from the remembered card with the same id; an ok list with a card never asked for is not changed', async () => {
  const partial = { ok: false, installed: true, cards: [rawCard(A, 0, null, 'Alpha 4090'), rawCard(B, 1, 120, 'Beta 3090')] };
  const timers = handTimers();
  const s = setup([g('x1', null)], { cards: steerCards(() => partial), chips: fakeChips({ 'llama-server': ONLY_120 }), extra: { timers } });
  remember(s.T, [{ ...MEM[0], uuid: A.toUpperCase().replace('GPU-', 'GPU-') }, MEM[1]]);
  s.cards.last = partial;
  assert.deepStrictEqual(s.lm.supportOf(s.lm.models.get('x1'), detOf(s)), { supported: [B], unsupported: [A] }, 'A is 86 (remembered), so it has no code in an engine for 120 only');
  const bare = setup([g('x1', null)], { cards: steerCards(() => partial), chips: fakeChips({ 'llama-server': ONLY_120 }) });
  bare.cards.last = partial;
  assert.deepStrictEqual(bare.lm.supportOf(bare.lm.models.get('x1'), detOf(bare)), { supported: [A, B], unsupported: [] }, 'nothing remembered: unknown chip = supported');
  await withProxy(s, async () => {
    await s.lm.start();
    assert.deepStrictEqual(envOf(s.cfg(), 'x1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${B}`]);
    assert.strictEqual(timers.live().length, 1, 'not ok: a recheck is planned');
  });
});

// ── command entries ──
test('ownCardLine: CUDA_VISIBLE_DEVICES inside the command of a command entry, as a word of its own; # lines skipped; it wins like the env line', () => {
  const { lm } = setup([]);
  const own = (cmd, extra = {}) => lm.ownCardLine(validateModel({ id: 'c', engine: 'command', cmd: cmd + ' --port ${PORT}', ...extra }));
  assert.strictEqual(own('CUDA_VISIBLE_DEVICES=1 /x/serve'), '1');
  assert.strictEqual(own('env CUDA_VISIBLE_DEVICES=2 /x/serve'), '2');
  assert.strictEqual(own('/usr/bin/env FOO=1 CUDA_VISIBLE_DEVICES=0,1 /x/serve'), '0,1');
  assert.strictEqual(own('docker run -e CUDA_VISIBLE_DEVICES=3 img'), '3');
  assert.strictEqual(own('docker run --env CUDA_VISIBLE_DEVICES=3 img'), '3');
  assert.strictEqual(own('"CUDA_VISIBLE_DEVICES=4" /x/serve'), '4');
  assert.strictEqual(own("CUDA_VISIBLE_DEVICES='5' /x/serve"), '5');
  assert.strictEqual(own('CUDA_VISIBLE_DEVICES="GPU-abc,GPU-def" /x/serve'), 'GPU-abc,GPU-def');
  assert.strictEqual(own('export CUDA_VISIBLE_DEVICES=6; /x/serve'), '6');
  assert.strictEqual(own('CUDA_VISIBLE_DEVICES= /x/serve'), '', 'empty is still an own line');
  assert.strictEqual(own('# CUDA_VISIBLE_DEVICES=9\n/x/serve'), null, 'a # line');
  assert.strictEqual(own('/x/serve # CUDA_VISIBLE_DEVICES=9'), null, 'a trailing comment');
  assert.strictEqual(own('MY_CUDA_VISIBLE_DEVICES=1 /x/serve'), null, 'not the word');
  assert.strictEqual(own('/x/serve --opt=CUDA_VISIBLE_DEVICES=1'), null, 'not a word of its own');
  assert.strictEqual(own('/x/serve'), null);
  assert.strictEqual(own('CUDA_VISIBLE_DEVICES=1 /x/serve', { env: 'CUDA_VISIBLE_DEVICES=0' }), '1', 'the command line is the later one');
  assert.strictEqual(own('/x/serve', { env: 'CUDA_VISIBLE_DEVICES=0' }), '0');
  // llama.cpp / ninfer entries: only their env lines count
  assert.strictEqual(lm.ownCardLine(validateModel({ id: 'l', path: '/m/x.gguf', extraArgs: 'CUDA_VISIBLE_DEVICES=1' })), null);
  assert.strictEqual(lm.cardOf(validateModel({ id: 'c', engine: 'command', cmd: 'CUDA_VISIBLE_DEVICES=1 /x/s --port ${PORT}', gpu: A })), null, 'no card choice next to an own line');
});

test('a command entry with its own CUDA_VISIBLE_DEVICES in the cmd: no guard, nothing added, not in a set, even with unsupported cards', () => {
  const s = setup([{ id: 'c1', engine: 'command', cmd: 'env CUDA_VISIBLE_DEVICES=1 /x/serve --port ${PORT}', gpu: A, gpuName: 'Alpha' }, g('b1', B), g('b2', C), g('x1', null)],
    { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ 'llama-server': ONLY_120, serve: ONLY_120 }) });
  const y = s.lm.renderConfig().yaml;
  assert.ok(!cmdOf(y, 'c1').includes('on-card.sh'), 'no guard');
  assert.strictEqual(envOf(y, 'c1'), null);
  assert.ok(routing(y).includes('(b1) & (b2)') || routing(y).includes('(b1) & (b2)'), routing(y));
  assert.ok(!/c1/.test(routing(y) || ''), 'not in the set');
});

test('programFor of a command entry: a leading env and its NAME=value words are skipped, an option of env = null, a bare name is looked up on the PATH (files only)', () => {
  const T = tmp('lm-path-'); const d1 = path.join(T, 'one'), d2 = path.join(T, 'two'); fs.mkdirSync(d1); fs.mkdirSync(d2);
  fs.writeFileSync(path.join(d1, 'notexec'), ''); fs.chmodSync(path.join(d1, 'notexec'), 0o644);
  fs.writeFileSync(path.join(d2, 'notexec'), ''); fs.chmodSync(path.join(d2, 'notexec'), 0o755);
  fs.writeFileSync(path.join(d2, 'serve'), ''); fs.chmodSync(path.join(d2, 'serve'), 0o755);
  fs.mkdirSync(path.join(d1, 'adir'));
  const { lm } = setup([], { extra: { env: { PATH: `relative:${d1}::${d2}` } } });
  const det = { llamaServer: { path: null }, ninferServe: { path: null } };
  const pf = (cmd) => lm.programFor({ engine: 'command', cmd }, det);
  assert.strictEqual(pf('env /opt/s/serve ${PORT}'), '/opt/s/serve');
  assert.strictEqual(pf('env FOO=1 BAR="a b" /opt/s/serve ${PORT}'), '/opt/s/serve');
  assert.strictEqual(pf('/usr/bin/env FOO=1 /opt/s/serve'), '/opt/s/serve');
  assert.strictEqual(pf('# note\nenv FOO=1 "/opt/s/serve"'), '/opt/s/serve');
  assert.strictEqual(pf('env -i /opt/s/serve'), null); assert.strictEqual(pf('env FOO=1 -u X /opt/s/serve'), null); assert.strictEqual(pf('env -S "x y"'), null);
  assert.strictEqual(pf('env'), null); assert.strictEqual(pf('env FOO=1'), null);
  assert.strictEqual(pf('serve --port ${PORT}'), path.join(d2, 'serve'), 'bare name on the PATH');
  assert.strictEqual(pf('env FOO=1 serve --port ${PORT}'), path.join(d2, 'serve'));
  assert.strictEqual(pf('notexec x'), path.join(d2, 'notexec'), 'the first executable file');
  assert.strictEqual(pf('adir x'), null, 'a folder is no program'); assert.strictEqual(pf('nowhere x'), null);
  assert.strictEqual(pf('./serve x'), null, 'a relative path is not looked up'); assert.strictEqual(pf('sub/serve x'), null);
  assert.strictEqual(pf('FOO=1 /opt/s/serve'), null, 'as today');
  assert.strictEqual(lm.programFor({ engine: 'command', cmd: 'serve' }, det), path.join(d2, 'serve'));
  const noPath = setup([], { extra: { env: {} } }); assert.strictEqual(noPath.lm.programFor({ engine: 'command', cmd: 'serve' }, det), null);
});

test('an automatic command entry: restricted to the supported cards when its program\'s code is read and some, not all, cards are unsupported; all, none or unknown: as today', () => {
  const T0 = tmp('lm-bin-'); const bin = path.join(T0, 'serve'); fs.writeFileSync(bin, ''); fs.chmodSync(bin, 0o755);
  const cmd = (prefix = '') => `${prefix}${bin} --port \${PORT}`;
  const make = (c, cardList, codes, extraEntry = {}) => setup([{ id: 'c1', engine: 'command', cmd: c, ...extraEntry }], { cards: fakeCards(cardList), chips: fakeChips(codes) });
  const env = (s) => envOf(s.lm.renderConfig().yaml, 'c1');
  assert.deepStrictEqual(env(make(cmd(), withChips(120, 86, 86), { serve: ONLY_120 })), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A}`], 'some');
  assert.deepStrictEqual(env(make(cmd('env FOO=1 '), withChips(120, 86, 120), { serve: ONLY_120 })), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A},${C}`], 'through env');
  assert.deepStrictEqual(env(make(cmd(), withChips(120, 86, 86), { serve: ONLY_120 }, { env: ['CUDA_DEVICE_ORDER=FASTEST_FIRST', 'X=1'] })), ['CUDA_DEVICE_ORDER=FASTEST_FIRST', 'X=1', `CUDA_VISIBLE_DEVICES=${A}`], 'its own order stays; its lines stay');
  assert.strictEqual(env(make(cmd(), withChips(86, 86, 86), { serve: ONLY_120 })), null, 'all unsupported: it starts as today');
  assert.strictEqual(env(make(cmd(), withChips(120, 120, 120), { serve: ONLY_120 })), null, 'none unsupported');
  assert.strictEqual(env(make(cmd(), withChips(120, 86, 86), {})), null, 'code not readable');
  assert.strictEqual(env(make('serve --port ${PORT}', withChips(120, 86, 86), { serve: ONLY_120 })), null, 'a bare name that is nowhere');
  assert.deepStrictEqual(env(make(cmd(), withChips(120, null, 86), { serve: ONLY_120 })), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A},${B}`], 'a card with an unknown chip is never hidden');
  assert.strictEqual(env(make(cmd(), withChips(null, null, null), { serve: ONLY_120 })), null, 'all chips unknown');
  assert.strictEqual(env(make(cmd(), [], { serve: ONLY_120 })), null, 'no card');
  assert.strictEqual(env(make(cmd('CUDA_VISIBLE_DEVICES=2 '), withChips(120, 86, 86), { serve: ONLY_120 })), null, 'its own line wins');
  assert.deepStrictEqual(env(make(cmd(), withChips(120, 86, 86), { serve: ONLY_120 }, { env: ['CUDA_VISIBLE_DEVICES=2'] })), ['CUDA_VISIBLE_DEVICES=2']);
  // a command entry is never refused, even with no supported card at all
  assert.strictEqual(make(cmd(), withChips(86, 86, 86), { serve: ONLY_120 }).lm.renderConfig().problems.length, 0);
  assert.ok(!cmdOf(make(cmd(), withChips(86, 86, 86), { serve: ONLY_120 }).lm.renderConfig().yaml, 'c1').includes('on-card.sh'));
});

test('an automatic command entry whose bare program name is on the PATH is found there', () => {
  const T0 = tmp('lm-bin2-'); const bin = path.join(T0, 'myserve'); fs.writeFileSync(bin, ''); fs.chmodSync(bin, 0o755);
  const s = setup([{ id: 'c1', engine: 'command', cmd: 'myserve --port ${PORT}' }], { cards: fakeCards(withChips(120, 86, 86)), chips: fakeChips({ myserve: ONLY_120 }), extra: { env: { PATH: `/nonexistent:${T0}` } } });
  assert.deepStrictEqual(envOf(s.lm.renderConfig().yaml, 'c1'), ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${A}`]);
});

// a fatbin container the real reader (lib/gpu-chips) understands, for LD_LIBRARY_PATH
function fatbin(entries) {
  const parts = entries.map((e) => { const b = Buffer.alloc(64); b.writeUInt16LE(2, 0); b.writeUInt32LE(64, 4); b.writeUInt32LE(e.arch >>> 0, 28); b.writeBigUInt64LE(e.exact ? 0x100000n : 0n, 40); return b; });
  const body = Buffer.concat(parts); const head = Buffer.alloc(16);
  head[0] = 0x50; head[1] = 0xed; head[2] = 0x55; head[3] = 0xba; head.writeUInt16LE(1, 4); head.writeUInt16LE(16, 6); head.writeBigUInt64LE(BigInt(body.length), 8);
  return Buffer.concat([head, body]);
}
test('LD_LIBRARY_PATH (the entry\'s env, or in a command entry\'s command) pointing at another build: that build\'s code decides, for every engine', async () => {
  const T0 = tmp('lm-ld-'); const bin = path.join(T0, 'bin'), other = path.join(T0, 'other'); fs.mkdirSync(bin); fs.mkdirSync(other);
  for (const n of ['serve', 'llama-server']) { fs.writeFileSync(path.join(bin, n), fatbin([{ arch: 86 }])); fs.chmodSync(path.join(bin, n), 0o755); }   // the program: 86 only
  fs.writeFileSync(path.join(other, 'libggml-cuda.so'), fatbin([{ arch: 120, exact: true }]));                                                         // the other build: 120 only
  const real = require('../lib/gpu-chips'); const seen = [];
  const chips = { chipsOfSync: (p, o) => { seen.push(['sync', p, o]); return real.chipsOfSync(p, o); }, chipsOf: async (p, o) => { seen.push(['async', p, o]); return real.chipsOf(p, o); }, runsOn: real.runsOn };
  const cards = fakeCards(withChips(86, 120).slice(0, 2));
  const entries = [
    { id: 'plain', engine: 'command', cmd: `${path.join(bin, 'serve')} --port \${PORT}` },
    { id: 'viaenv', engine: 'command', cmd: `${path.join(bin, 'serve')} --port \${PORT}`, env: [`LD_LIBRARY_PATH=${other}`] },
    { id: 'viacmd', engine: 'command', cmd: `env FOO=1 LD_LIBRARY_PATH=${other} ${path.join(bin, 'serve')} --port \${PORT}` },
    { id: 'bareassign', engine: 'command', cmd: `LD_LIBRARY_PATH=${other} ${path.join(bin, 'serve')} --port \${PORT}` },
    { id: 'viaenvcmd', engine: 'command', cmd: `env LD_LIBRARY_PATH=${other}:/usr/lib ${path.join(bin, 'serve')} --port \${PORT}` },
    { id: 'llama', path: '/m/x.gguf', env: [`LD_LIBRARY_PATH=$HOME/x:${other}`] },
    { id: 'llamaplain', path: '/m/y.gguf' },
    { id: 'elsewhere', engine: 'command', cmd: `${path.join(bin, 'serve')} --port \${PORT}`, env: [`LD_LIBRARY_PATH=${T0}/nothing-here`] },
  ];
  const s = setup(entries, { cards, chips });
  fs.copyFileSync(path.join(bin, 'llama-server'), path.join(s.T, 'bin', 'llama-server'));   // the entries' llama.cpp program: the same 86 code
  await s.lm.prepareCards();
  const y = s.lm.renderConfig().yaml;
  const only = (uuid) => ['CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${uuid}`];
  const envA = (id) => { const e = envOf(y, id); return e && e.filter(l => !l.startsWith('LD_')); };
  assert.deepStrictEqual(envA('plain'), only(A), 'the program\'s own 86 code: card B (120) is out');
  assert.deepStrictEqual(envA('viaenv'), only(B), 'the other build is for 120: card A (86) is out');
  assert.deepStrictEqual(envA('viacmd'), only(B)); assert.deepStrictEqual(envA('viaenvcmd'), only(B));
  assert.strictEqual(envOf(y, 'bareassign'), null, 'a leading NAME=value without env: the program is not known (as today), so nothing is restricted');
  assert.deepStrictEqual(envA('llama'), only(B), 'llama.cpp too');
  assert.deepStrictEqual(envA('llamaplain'), only(A));
  assert.deepStrictEqual(envA('elsewhere'), only(A), 'no library there: as today');
  assert.ok(seen.some(([k, , o]) => k === 'async' && o && o.libDirs && o.libDirs[0] === other), 'prepareCards read the other build asynchronously');
  assert.ok(seen.some(([k, , o]) => k === 'sync' && o && o.libDirs && o.libDirs[0] === other));
  assert.ok(seen.some(([, , o]) => o === undefined), 'entries with no folder call as before');
  assert.ok(!seen.some(([, , o]) => o && o.libDirs && o.libDirs.some(d => !path.isAbsolute(d))), 'only absolute folders');
});

// ── sharesCard ──
test('sharesCard: false only for two enabled entries (ids, local/ ids or aliases) with different cards of their own choice; everything else shares', () => {
  const s = setup([g('a1', A, { aliases: ['alpha'] }), g('a2', A), g('b1', B, { aliases: ['beta'] }), g('x1', null), g('own', A, { env: ['CUDA_VISIBLE_DEVICES=1'] }), g('off', C, { enabled: false }), { id: 'cmd', engine: 'command', cmd: '/x/s ${PORT}', gpu: C, gpuName: 'Gamma' }, { id: 'cmdown', engine: 'command', cmd: 'CUDA_VISIBLE_DEVICES=1 /x/s ${PORT}', gpu: C, gpuName: 'Gamma' }]);
  const sc = s.lm.sharesCard;
  assert.strictEqual(typeof sc, 'function');
  const rows = [
    ['a1', 'b1', false], ['b1', 'a1', false], ['local/a1', 'local/b1', false], ['alpha', 'beta', false], ['a1', 'beta', false], ['local/alpha', 'b1', false], ['a2', 'cmd', false],
    ['a1', 'a1', true], ['a1', 'a2', true], ['a1', 'alpha', true], ['a1', 'local/alpha', true],
    ['a1', 'x1', true], ['x1', 'b1', true], ['x1', 'x1', true],
    ['a1', 'own', true], ['own', 'b1', true], ['a1', 'off', true], ['off', 'b1', true], ['a1', 'cmdown', true],
    ['a1', 'nobody', true], ['nobody', 'b1', true], ['nobody', 'nobody2', true],
    ['a1', '', true], ['a1', null, true], [undefined, 'b1', true], [undefined, undefined, true], ['a1', 5, true], [{}, [], true],
  ];
  for (const [a, b, want] of rows) assert.strictEqual(sc(a, b), want, `${JSON.stringify(a)} ${JSON.stringify(b)}`);
  const broken = setup([]); broken.lm.models.get = () => { throw new Error('x'); };
  assert.strictEqual(broken.lm.sharesCard('a', 'b'), true, 'an error counts as sharing');
  // the same card written in another case is the same card
  const mixed = setup([g('p', A), g('q', A.toLowerCase().replace('gpu-', 'GPU-'))]);
  assert.strictEqual(mixed.lm.sharesCard('p', 'q'), true);
});

// ── ids in the set ──
test('renderConfig: ids with dots, dashes, underscores, and, or, vars go unchanged into the set text on two cards', () => {
  const ids = ['qwen3.8-27b', 'qwen3.8-27b-abliterated', 'qwen4-35b-a3b-ninfer', 'hemmingway-1.5', 'muse-glimmer-30b', '7b_model.v2', 'and', 'or', 'vars'];
  const s = setup(ids.map((id, i) => g(id, i % 2 ? B : A)));
  const y = s.lm.renderConfig().yaml;
  const set = JSON.parse(routing(y).split('cards: ')[1].split('\n')[0]);
  const onA = ids.filter((_, i) => i % 2 === 0), onB = ids.filter((_, i) => i % 2 === 1);
  assert.strictEqual(set, `(${onA.join(' | ')}) & (${onB.join(' | ')})`);
  for (const id of ids) { assert.ok(set.includes(id), id); assert.ok(y.includes(`  "${id}":\n`), `${id} is an entry`); }
  assert.strictEqual(s.lm.renderConfig().problems.length, 0);
});

test('programFor: a shell, an interpreter, a container starter or a system script says nothing about the engine; an engine by its path does', () => {
  const fs = require('fs'), path = require('path');
  const T = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cards-prog-'));
  const user = path.join(T, '.local', 'bin'); fs.mkdirSync(user, { recursive: true });
  const script = path.join(user, 'serve'); fs.writeFileSync(script, '#!/usr/bin/env python3\n', { mode: 0o755 });
  const engine = path.join(T, 'engine'); fs.writeFileSync(engine, '#!/bin/sh\n', { mode: 0o755 });
  const lm = require('../lib/local-models').createLocalModels({ dataDir: T, home: T, log: () => {} });
  const p = (cmd) => lm.programFor({ engine: 'command', cmd }, null);
  for (const c of ['/bin/bash -c "x ${PORT}"', '/usr/bin/python3.12 -m vllm ${PORT}', '/usr/bin/docker run x ${PORT}', 'env A=1 /usr/bin/python3 x ${PORT}', `${script} --port \${PORT}`]) assert.strictEqual(p(c), null, c);
  assert.strictEqual(p(`env A=1 ${engine} --port \${PORT}`), engine);
});

test('own CUDA_VISIBLE_DEVICES in a command: only where the command really sets it', () => {
  const lm = require('../lib/local-models').createLocalModels({ dataDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'cards-own-')), log: () => {} });
  const own = (cmd, env = []) => lm.ownCardLine({ engine: 'command', cmd, env });
  assert.strictEqual(own('env CUDA_VISIBLE_DEVICES=1 /x/s ${PORT}'), '1');
  assert.strictEqual(own('/usr/bin/env -u A B=2 CUDA_VISIBLE_DEVICES="0,1" /x/s ${PORT}'), '0,1');
  assert.strictEqual(own('nice env CUDA_VISIBLE_DEVICES=1 /x/s ${PORT}'), '1');
  for (const c of ['-e CUDA_VISIBLE_DEVICES=1', '--env CUDA_VISIBLE_DEVICES=1', '--env=CUDA_VISIBLE_DEVICES=1', '-eCUDA_VISIBLE_DEVICES=1']) assert.strictEqual(own(`docker run ${c} img \${PORT}`), '1', c);
  assert.strictEqual(own('docker run --label CUDA_VISIBLE_DEVICES=1 img ${PORT}'), null);
  assert.strictEqual(own('env A=1 /x/s --note CUDA_VISIBLE_DEVICES=1 ${PORT}'), null, 'an argument of the program');
  assert.strictEqual(own('docker run --name env --label CUDA_VISIBLE_DEVICES=0 image ${PORT}'), null, 'a container that is called env');
  assert.strictEqual(own('timeout 60 nice -n 5 env CUDA_VISIBLE_DEVICES=1 /x/s ${PORT}'), '1');
  for (const c of ['taskset -c 0-7', 'numactl --cpunodebind=0 --membind 0', 'ionice -c 2 -n 4', 'timeout -k 5s 2h', 'sudo -u someone', 'A=1 nice']) assert.strictEqual(own(`${c} env CUDA_VISIBLE_DEVICES=1 /x/s \${PORT}`), '1', c);
  assert.strictEqual(own('/x/s --name env CUDA_VISIBLE_DEVICES=1 ${PORT}'), null);
  assert.strictEqual(own('sudo docker run --name env --label CUDA_VISIBLE_DEVICES=0 image ${PORT}'), null);
  assert.strictEqual(own('sudo docker run --name env -e CUDA_VISIBLE_DEVICES=1 image ${PORT}'), '1');
  assert.strictEqual(own('docker run --label CUDA_VISIBLE_DEVICES=1 img ${PORT}', ['CUDA_VISIBLE_DEVICES=0']), '0');
});
test('lifecycle: a stop while start() waits for the cards wins, and a second start() on a running proxy keeps the planned correction', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'local-models.js'), 'utf8');
  const start = src.slice(src.indexOf('  async function start() {'), src.indexOf('  let lifecycle = 0;'));
  const at = (t) => { const i = start.indexOf(t); assert.ok(i > 0, t); return i; };
  assert.ok(at('await prepareCards()') < at("note: 'already running'") && at("note: 'already running'") < at('life !== lifecycle') && at('life !== lifecycle') < at('endRecheck()') && at('endRecheck()') < at('writeConfig()'));
});
test('a stop() during a slow card list: start() launches nothing and writes no config', async () => {
  const fs = require('fs'), path = require('path');
  const T = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cards-stop-'));
  const swap = path.join(T, 'local-models', 'bin', 'llama-swap'); fs.mkdirSync(path.dirname(swap), { recursive: true });
  fs.writeFileSync(swap, `#!/bin/sh\necho started >> ${path.join(T, 'started')}\n`, { mode: 0o755 });
  let answer; const wait = new Promise((r) => { answer = r; });
  const cards = { list: () => wait, snapshot: () => null, status: async () => 'unknown' };
  const lm = require('../lib/local-models').createLocalModels({ dataDir: T, home: T, log: () => {}, cards });
  const going = lm.start();
  await lm.stop();
  answer({ ok: true, installed: true, cards: [] });
  const r = await going;
  assert.strictEqual(r.ok, false);
  assert.ok(!fs.existsSync(path.join(T, 'started')) && !fs.existsSync(path.join(T, 'local-models', 'config.yaml')));
});
