'use strict';
// Remote computers, per-stage timing: the timer, the capture's onStage marks, the batch script's MMT markers and their parser, and the timings.jsonl row
// written after a screenshot and a batch (stage names, milliseconds and counters only).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const jpeg = require('jpeg-js');
const { createTimer, createTimingLog } = require('../modules/remote-computers/lib/timing');
const { captureDesktop } = require('../modules/remote-computers/lib/kvmshot');
const win = require('../modules/remote-computers/lib/windows');
const { MeshError } = require('../modules/remote-computers/lib/meshclient');
const { createRemote } = require('../modules/remote-computers/server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-timing-'));

// ── the timer ──
test('timing: createTimer marks whole ms since the start; sub() prefixes; summary is one compact line', () => {
  let t = 1000;
  const T = createTimer(() => t);
  t += 14; T.mark('resolve');
  t += 24.4; T.mark('cookie');
  const c = T.sub('capture1');
  t += 100; c.mark('frame', { tiles: 135, px: 8294400, junk: { a: 1 }, 'bad key': 3 });
  c.sub('x').mark('deep');
  t += 5; T.mark('total');
  assert.deepStrictEqual(T.rows(), [
    { name: 'resolve', ms: 14 }, { name: 'cookie', ms: 38 },
    { name: 'capture1.frame', ms: 138, extra: { tiles: 135, px: 8294400 } }, { name: 'capture1.x.deep', ms: 138 }, { name: 'total', ms: 143 },
  ]);
  assert.strictEqual(T.summary(), 'resolve=14 cookie=38 capture1.frame=138 capture1.frame.tiles=135 capture1.frame.px=8294400 capture1.x.deep=138 total=143');
  assert.strictEqual(T.stages()['capture1.frame.tiles'], 135);
  T.mark('resolve');
  assert.ok(T.rows().some((r) => r.name === 'resolve#2'), 'a stage that happens twice keeps both');
});

// ── the capture's onStage ──
class FakeWs extends EventEmitter { constructor() { super(); this.sent = []; } send(d) { this.sent.push(d); } close() {} }
const u16 = (n) => [(n >> 8) & 255, n & 255];
function solid(w, h, [r, g, b]) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255; }
  return Buffer.from(jpeg.encode({ data, width: w, height: h }, 95).data);
}
const cmdScreen = (w, h) => Buffer.from([0, 7, 0, 8, ...u16(w), ...u16(h)]);
const cmdTile = (x, y, jpg) => Buffer.concat([Buffer.from([0, 3, ...u16(8 + jpg.length), ...u16(x), ...u16(y)]), jpg]);
const cmdDisplays = (ids, sel) => Buffer.from([0, 11, ...u16(6 + ids.length * 2 + 2), ...u16(ids.length), ...ids.flatMap(u16), ...u16(sel)]);
function cmdInfo(entries) {
  const b = Buffer.alloc(4 + entries.length * 10);
  b.writeUInt16BE(82, 0); b.writeUInt16BE(b.length, 2);
  entries.forEach((e, i) => { const p = 4 + i * 10; b.writeUInt16BE(e.id, p); b.writeInt16BE(e.x, p + 2); b.writeInt16BE(e.y, p + 4); b.writeUInt16BE(e.w, p + 6); b.writeUInt16BE(e.h, p + 8); });
  return b;
}
function run(onStage) {
  const ws = new FakeWs();
  const p = captureDesktop(ws, { timeoutMs: 5000, onStage });
  ws.emit('message', Buffer.from('c'), false);
  ws.emit('message', cmdScreen(64, 48), true);
  ws.emit('message', cmdDisplays([0], 0), true);
  ws.emit('message', cmdInfo([{ id: 0, x: 0, y: 0, w: 64, h: 48 }]), true);
  for (const [x, y] of [[0, 0], [32, 0], [0, 24], [32, 24]]) ws.emit('message', cmdTile(x, y, solid(32, 24, [200, 30, 30])), true);
  return p;
}

test('timing: captureDesktop reports its stages in order, with tile and pixel counts', async () => {
  const got = [];
  const r = await run((name, extra) => got.push([name, extra]));
  assert.ok(r.jpeg.length > 0);
  assert.deepStrictEqual(got.map((g) => g[0]), ['relay', 'screen', 'displays', 'frame', 'main', 'encode']);
  assert.deepStrictEqual(got[1][1], { w: 64, h: 48 });
  assert.deepStrictEqual(got[3][1], { tiles: 4, px: 64 * 48 });
});

test('timing: an onStage that throws never breaks the capture', async () => {
  let n = 0;
  const r = await run(() => { n++; throw new Error('boom'); });
  assert.ok(r.jpeg.length > 0);
  assert.ok(n >= 6);
  assert.ok((await run('not a function')).jpeg.length > 0, 'a non-function is ignored');
});

// ── the batch script's markers ──
test('timing: batchScript has the three constant MMT markers and none of the typed text near them', () => {
  const text = 'SECRET-typed-words';
  const s = win.batchScript({ steps: [{ do: 'type', text }, { do: 'wait', ms: 5 }] });
  const marks = s.match(/Write-Output \('MMT (start|ready|done) ' \+ \$mmsw\.ElapsedMilliseconds\)/g);
  assert.strictEqual(marks.length, 3);
  assert.deepStrictEqual(marks.map((m) => /MMT (\w+)/.exec(m)[1]), ['start', 'ready', 'done']);
  assert.ok(s.indexOf('MMT start') < s.indexOf('Add-Type -TypeDefinition'), 'start is first');
  assert.ok(s.indexOf('MMT ready') > s.lastIndexOf('Add-Type'), 'ready is after every Add-Type');
  assert.ok(s.indexOf('MMT done') > s.indexOf(text) && s.indexOf('MMT done') < s.indexOf('STEPS DONE'));
  const other = win.batchScript({ steps: [{ do: 'type', text: 'something else entirely' }, { do: 'wait', ms: 9 }] });
  const stmts = (x) => x.match(/\$mmsw = [^;]+;|Write-Output \('MMT \w+ ' \+ \$mmsw\.ElapsedMilliseconds\)/g);
  assert.deepStrictEqual(stmts(s), stmts(other), 'the marker text does not depend on the steps');
  for (const m of ['MMT start', 'MMT ready', 'MMT done']) {
    const i = s.indexOf(m);
    assert.ok(!s.slice(Math.max(0, i - 60), i + 90).includes('SECRET'));
  }
  assert.strictEqual(win.parseBatch(s), null, 'the echo of the line is not an answer');
});

test('timing: parseBatch ignores MMT lines and returns them as timing', () => {
  const out = 'PS C:\\> MMT start 0\r\nMMT ready 910\r\nSTEP 2 FAILED: no\r\nMMT done 1500\r\nMMOK\r\n';
  assert.deepStrictEqual(win.parseBatch(out), { failed: 2, message: 'no', timing: { start: 0, ready: 910, done: 1500, compile: 910, steps: 590 } });
  assert.deepStrictEqual(win.parseBatch('MMT start 0\nMMT ready 5\nMMT done 9\nSTEPS DONE 3\nMMOK\n'), { done: 3, timing: { start: 0, ready: 5, done: 9, compile: 5, steps: 4 } });
  assert.deepStrictEqual(win.parseBatch('STEPS DONE 3\r\nMMOK\r\n'), { done: 3 }, 'no markers, no timing');
  assert.strictEqual(win.parseBatch('MMT start 0\nMMT ready 5\nMMT done 9\nMMOK\n'), null);
  assert.deepStrictEqual(win.parseBatch('the MMT ready 7 here\nSTEPS DONE 1\n'), { done: 1 });
  assert.ok(win.sawOk('MMT done 9\r\nMMOK\r\n'));
});

// ── the tools write a row ──
const ID_A = 'Abcdefghijkl0123456789';
const NODES = { 'mesh//g1': [{ _id: `node//${ID_A}`, name: 'demo-pc', osdesc: 'Windows 11 Pro', conn: 1, agct: 1783000000000, agent: { id: 4, ver: 12 } }] };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a picture')]);
function setup() {
  const home = tmp();
  const logs = [], handlers = {};
  const client = { request: async (action, fields) => { if (handlers[action]) return handlers[action](fields); if (action === 'nodes') return { action: 'nodes', nodes: NODES }; throw new MeshError('Unexpected action in the test.', 'EMESH'); } };
  class FakeWS extends EventEmitter { constructor() { super(); setImmediate(() => this.emit('open')); } close() {} }
  const person = { request: async (a) => ({ action: a, result: 'OK' }), exchange: async () => ({ action: 'authcookie', cookie: 'CooKie$1@x', rcookie: 'rCooKie$2@y' }) };
  const captureDesktop = async (ws, opts) => {
    for (const n of ['relay', 'screen', 'displays', 'frame', 'main', 'encode']) opts.onStage(n, n === 'frame' ? { tiles: 4, px: 100 } : undefined);
    return { width: 1600, height: 900, screenWidth: 1920, screenHeight: 1080, primaryKnown: true, onPrimary: true, jpeg: JPEG };
  };
  const remote = createRemote({
    env: { MODULE_SETTINGS: JSON.stringify({ levels: ['sam:drive'], session_minutes: 30, click_jitter: 0 }), CONNECTOR_DATA_HOME: home },
    write: () => {}, log: (...a) => logs.push(a.join(' ')),
    deps: {
      agentClient: client, group: 'mesh//g1', WebSocket: FakeWS, captureDesktop, personClient: person, adminClient: { request: async () => ({ success: 1 }) },
      personStore: { read: () => ({ user: 'person', pass: 'pw' }), write() {} }, endpoint: () => ({ port: 9971, servername: 'hub.example.ts.net', ca: 'CA-PEM' }),
      gate: { require: async () => 'look', stillValid: () => true },
    },
  });
  let n = 0;
  const call = async (name, args) => { const r = (await remote.handle({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } })).result; return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text); };
  return { home, logs, handlers, call, file: path.join(home, 'timings.jsonl') };
}
const AGENT = { __agent: 'sam', __call: 'call-1' };
const rowsOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('timing: a screenshot writes one row with its stage names, one log line, mode 0600, and no typed text', async () => {
  const t = setup();
  const r = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.ok(r.shot);
  const rows = rowsOf(t.file);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['ok', 'pc', 'stages', 't', 'tool']);
  assert.strictEqual(rows[0].tool, 'screenshot');
  assert.strictEqual(rows[0].pc, 'demo-pc');
  assert.strictEqual(rows[0].ok, true);
  assert.ok(!Number.isNaN(Date.parse(rows[0].t)));
  assert.deepStrictEqual(Object.keys(rows[0].stages).filter((n) => !/\.(tiles|px)$/.test(n)), [
    'resolve', 'gate', 'capture1.person', 'capture1.cookie', 'capture1.relay', 'capture1.pc', 'capture1.screen', 'capture1.displays', 'capture1.frame', 'capture1.main', 'capture1.encode', 'capture1.tunnel', 'capture1', 'save', 'total',
  ]);
  for (const n of ['resolve', 'gate', 'capture1.cookie', 'capture1.relay', 'capture1.tunnel', 'capture1.pc', 'capture1.frame', 'capture1.encode', 'capture1', 'save', 'total']) assert.ok(n in rows[0].stages, n);
  assert.strictEqual(rows[0].stages['capture1.frame.tiles'], 4);
  assert.ok(Object.values(rows[0].stages).every((v) => Number.isInteger(v) && v >= 0));
  assert.ok(t.logs.some((l) => /^timing screenshot demo-pc resolve=\d+ .*total=\d+$/.test(l)));
  assert.strictEqual(fs.statSync(t.file).mode & 0o777, 0o600);
});

test('timing: a batch writes a row with lock, run, ps and the nested shot.* stages; an error is a row too; typed text never reaches the file or the log', async () => {
  const t = setup();
  const shot = (await t.call('screenshot', { ...AGENT, computer: 'demo-pc' })).shot;
  t.handlers.runcommands = async () => ({ result: 'MMT start 0\r\nMMT ready 800\r\nMMT done 1000\r\nSTEPS DONE 3\r\nMMOK\r\n' });
  const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps: [{ do: 'click', x: 7, y: 8 }, { do: 'type', text: 'secret words' }, { do: 'key', keys: 'ctrl+c' }] });
  assert.strictEqual(r.ok, true);
  const rows = rowsOf(t.file);
  assert.strictEqual(rows.length, 2);
  const b = rows[1];
  assert.strictEqual(b.tool, 'batch');
  assert.strictEqual(b.ok, true);
  for (const n of ['resolve', 'checks', 'authorize', 'lock', 'run', 'ps', 'ps.compile', 'ps.steps', 'shot.resolve', 'shot.gate', 'shot.capture1.frame', 'shot.save', 'total']) assert.ok(n in b.stages, n);
  assert.strictEqual(b.stages['ps.compile'], 800);
  assert.strictEqual(b.stages['ps.steps'], 200);
  t.handlers.runcommands = async () => { throw new MeshError('nope', 'EMESH'); };
  await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps: [{ do: 'type', text: 'secret words' }] });
  const rows2 = rowsOf(t.file);
  assert.strictEqual(rows2.length, 3);
  assert.strictEqual(rows2[2].ok, false);
  const all = fs.readFileSync(t.file, 'utf8') + t.logs.filter((l) => /^timing /.test(l)).join('\n');
  assert.ok(!/secret|ctrl|\bsam\b/.test(all), 'no typed text, keys or agent names');
  // a batch refused before its computer is known leaves no row
  await t.call('batch', { ...AGENT, computer: 'demo-pc', steps: [{ do: 'key', keys: 'nope' }] });
  assert.strictEqual(rowsOf(t.file).length, 3);
});

test('timing: the file is trimmed to its newest half when over the limit; a write failure is logged once and never thrown', () => {
  const dir = tmp();
  const file = path.join(dir, 'timings.jsonl');
  const logs = [];
  let i = 0;
  const lg = createTimingLog({ file, log: (...a) => logs.push(a.join(' ')), maxBytes: 3000 });
  const timer = () => { const T = createTimer(); T.mark('resolve'); T.mark('total'); return T; };
  for (; i < 60; i++) lg.record({ tool: 'screenshot', pc: `pc-${i}`, ok: true, timer: timer() });
  const size = fs.statSync(file).size;
  assert.ok(size <= 3000 + 300, `size ${size}`);
  const rows = rowsOf(file);
  assert.ok(rows.length < 60 && rows.length > 5);
  assert.strictEqual(rows[rows.length - 1].pc, 'pc-59', 'the newest row is kept');
  assert.ok(rows.every((r, k) => k === 0 || Number(r.pc.slice(3)) === Number(rows[k - 1].pc.slice(3)) + 1), 'a contiguous run of the newest rows');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const bad = createTimingLog({ file: path.join(dir, 'missing', 'timings.jsonl'), log: (...a) => logs.push(a.join(' ')) });
  for (let k = 0; k < 3; k++) assert.doesNotThrow(() => bad.record({ tool: 'batch', pc: 'x', ok: false, timer: timer() }));
  assert.strictEqual(logs.filter((l) => /timings could not be written/.test(l)).length, 1);
});
