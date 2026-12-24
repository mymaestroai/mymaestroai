'use strict';
// Remote computers, the batch tool: up to 20 click / type / key / scroll / wait steps in ONE PowerShell line, then one screenshot. Nothing here talks to a
// computer: the script is built and read back, and the MeshCentral client, the screen channel and the gate are stand-ins (as in remote-computers-tools.test.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createGate } = require('../modules/remote-computers/lib/gate');
const win = require('../modules/remote-computers/lib/windows');
const { MeshError } = require('../modules/remote-computers/lib/meshclient');
const { createRemote, TOOLS } = require('../modules/remote-computers/server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-batch-'));
const FORBIDDEN = [/\biex\b/i, /Invoke-Expression/i, /FromBase64String/, /EncodedCommand|\s-enc\b/i, /[\r\n]/];
const plain = (line) => {
  assert.strictEqual(typeof line, 'string');
  assert.ok(line.length > 0 && line.length <= 60000, `line length ${line.length}`);
  for (const re of FORBIDDEN) assert.doesNotMatch(line, re);
  return line;
};
// Evaluates psLiteral's grammar and nothing else: '...' ('' for a quote) or (-join @(piece,piece,...)) with pieces '...' or [char]0xHHHH.
const evalLiteral = (src) => {
  let i = 0;
  const quoted = () => {
    assert.strictEqual(src[i], "'");
    i++;
    let out = '';
    for (;;) {
      assert.ok(i < src.length, 'unterminated');
      if (src[i] === "'") { if (src[i + 1] === "'") { out += "'"; i += 2; continue; } i++; return out; }
      const c = src.charCodeAt(i);
      assert.ok(c >= 0x20 && c <= 0x7e, 'not printable ASCII');
      out += src[i++];
    }
  };
  if (src === "''") return '';
  if (src.startsWith('(-join @(')) {
    i = 9;
    let out = '';
    for (;;) {
      if (src[i] === "'") out += quoted();
      else { const m = /^\[char\]0x([0-9A-F]{4})/.exec(src.slice(i)); assert.ok(m, 'piece'); out += String.fromCharCode(parseInt(m[1], 16)); i += m[0].length; }
      if (src[i] === ',') { i++; continue; }
      break;
    }
    assert.strictEqual(src.slice(i), '))');
    return out;
  }
  const out = quoted();
  assert.strictEqual(i, src.length);
  return out;
};
// The literal the type statements hold: "$mmt = <literal>; [MMIn]::TypeText($mmt)".
const typedLiteral = (script) => {
  const at = script.indexOf('$mmt = ') + 7;
  return evalLiteral(script.slice(at, script.indexOf('; [MMIn]::TypeText($mmt)', at)));
};
// The script's step blocks (the text of each guarded block, in order).
const blocksOf = (script) => script.split('if ($mmfail -eq 0) { try { ').slice(1);

// ── the script: windows.batchScript ──────────────────────────────────────────────────────────────
const S = { screenWidth: 1920, screenHeight: 1080, jitter: 0 };

test('batch script: ONE plain line; the steps are in the given order, each in its own guarded block, the end says STEPS DONE n', () => {
  const steps = [
    { do: 'click', x: 10, y: 20 },
    { do: 'type', text: 'abc' },
    { do: 'key', keys: 'f5' },
    { do: 'scroll', amount: -2, x: 30, y: 40 },
    { do: 'scroll', amount: 3 },
    { do: 'wait', ms: 1234 },
    { do: 'click', x: 50, y: 60, button: 'right', double: true },
  ];
  const s = plain(win.batchScript({ steps, ...S }));
  const blocks = blocksOf(s);
  assert.strictEqual(blocks.length, 7);
  assert.match(blocks[0], /\$mmx = 10; \$mmy = 20;.*SetCursorPos.*Mouse\(2, 0\).*Mouse\(4, 0\)/);
  assert.match(blocks[1], /\$mmt = 'abc'; \[MMIn\]::TypeText\(\$mmt\)/);
  assert.match(blocks[2], /Key\(116, 0\).*Key\(116, 2\)/);
  assert.match(blocks[3], /\$mmx = 30; \$mmy = 40;.*Mouse\(0x0800, -240\)/);
  assert.match(blocks[4], /^\[MMIn\]::Mouse\(0x0800, 360\)/);
  assert.doesNotMatch(blocks[4], /\$mmx/, 'a scroll without a place does not move the cursor');
  assert.match(blocks[5], /^\[MMIn\]::Pause\(1234\) \}/);
  assert.match(blocks[6], /\$mmx = 50; \$mmy = 60;.*Mouse\(8, 0\).*Mouse\(16, 0\).*Mouse\(8, 0\).*Mouse\(16, 0\)/, 'a right double click');
  blocks.forEach((b, i) => assert.ok(b.includes(`catch { $mmfail = ${i + 1};`), `block ${i + 1} says its own number`));
  // the order in the script is the order of the steps
  const order = ['Mouse(2, 0)', "$mmt = 'abc'", 'Key(116, 0)', 'Mouse(0x0800, -240)', 'Mouse(0x0800, 360)', 'Pause(1234)', 'Mouse(8, 0)'].map((m) => s.indexOf(m));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), order.join(','));
  // one helper, one DPI call, one Forms load, ends: STEPS DONE 7, then MMOK
  assert.strictEqual((s.match(/Add-Type -TypeDefinition/g) || []).length, 1);
  assert.strictEqual((s.match(/\[MMIn\]::Aware\(\)/g) || []).length, 1);
  assert.strictEqual((s.match(/Add-Type -AssemblyName System\.Windows\.Forms/g) || []).length, 1);
  assert.match(s, /; if \(\$mmfail -eq 0\) \{ Write-Output \('STEPS DONE ' \+ 7\) \}; Write-Output 'MMOK'$/);
  assert.match(s, /^\$ErrorActionPreference = 'Stop'; \$ProgressPreference = 'SilentlyContinue'; (?:\$mmsw = [^;]+; Write-Output \('MMT start ' \+ \$mmsw\.ElapsedMilliseconds\); )?Add-Type -TypeDefinition /);
  // the marker texts are never in one piece in the line, so the shell's echo of the line cannot be read as an answer
  assert.strictEqual(win.parseBatch(s), null);
  assert.strictEqual(win.parseBatch(`PS C:\\> ${s}\r\n`), null);
});

test('batch script: without a click or a positioned scroll nothing reads the screen (no Forms load, no main-screen check)', () => {
  const s = plain(win.batchScript({ steps: [{ do: 'key', keys: 'ctrl+a' }, { do: 'wait', ms: 0 }, { do: 'scroll', amount: 1 }], expectedPrimary: '\\\\.\\DISPLAY1' }));
  assert.doesNotMatch(s, /System\.Windows\.Forms|DeviceName|SetCursorPos\(\$mmx/);
});

test('batch script: the click and positioned scroll move like the single ones (the same approach path and jitter), one more start of the cursor read per click', () => {
  const seeded = (a) => { let i = 0; return () => a[i++ % a.length]; };
  const seq = [0.1, 0.2, 0.9, 0.05, 0.3, 0.85, 0.4, 0.6, 0.7];
  // The batch holds the very statements the single click builds from the same random sequence.
  const single = win.clickScript({ x: 960, y: 540, screenWidth: 1920, screenHeight: 1080, rnd: seeded(seq) });
  const batch = win.batchScript({ steps: [{ do: 'click', x: 960, y: 540 }], screenWidth: 1920, screenHeight: 1080, rnd: seeded(seq) });
  const body = (s) => s.slice(s.indexOf('$mmcur ='), s.indexOf('Write-Output'));
  assert.ok(body(single).includes('$mmcur = [System.Windows.Forms.Cursor]::Position'));
  assert.ok(batch.includes(body(single).replace(/ ?;? ?$/, '').split('; Write-Output')[0].trimEnd().replace(/;$/, '')), 'the same walk to the place and the same click');
  assert.match(batch, /\$mmcur = \[System\.Windows\.Forms\.Cursor\]::Position/);
  const walks = win.batchScript({ steps: [{ do: 'click', x: 5, y: 5 }, { do: 'click', x: 9, y: 9 }, { do: 'scroll', amount: 1, x: 7, y: 7 }], screenWidth: 100, screenHeight: 100 });
  assert.strictEqual((walks.match(/\$mmcur = \[System\.Windows\.Forms\.Cursor\]::Position/g) || []).length, 2, 'one walk per click');
  assert.strictEqual((walks.match(/\$mmb = \[System\.Windows\.Forms\.Screen\]::PrimaryScreen\.Bounds/g) || []).length, 3, 'the live screen size is checked for every placed step');
  assert.strictEqual(blocksOf(win.batchScript({ steps: [{ do: 'scroll', amount: 1, x: 7, y: 7 }], screenWidth: 100, screenHeight: 100, jitter: 0 })).length, 1);
  assert.throws(() => win.batchScript({ steps: [{ do: 'click', x: 1, y: 1 }], ...S, jitter: 51 }), win.WindowsError);
  assert.throws(() => win.batchScript({ steps: [{ do: 'click', x: 1, y: 1 }], screenWidth: 0, screenHeight: 5 }), win.WindowsError);
});

test('batch script: the main-screen name is checked at the start AND as the first statement of every click and positioned scroll, before its first move', () => {
  const name = '\\\\.\\DISPLAY2';
  const s = plain(win.batchScript({
    steps: [{ do: 'click', x: 5, y: 5 }, { do: 'scroll', amount: 2, x: 8, y: 8 }, { do: 'click', x: 6, y: 6, double: true }], screenWidth: 100, screenHeight: 100, expectedPrimary: name,
  }));
  const hits = s.match(/PrimaryScreen\.DeviceName/g) || [];
  assert.strictEqual(hits.length, 4, 'the start, two clicks and one positioned scroll');
  const at = s.indexOf(`PrimaryScreen.DeviceName -ne '${name}'`);
  assert.ok(at > s.indexOf('[MMIn]::Aware()'));
  assert.ok(at > s.indexOf('Add-Type -AssemblyName System.Windows.Forms'));
  for (const first of ['[MMIn]::SetCursorPos', '$mmx =', '$mmcur', 'Forms.Cursor]::Position']) {
    const i = s.indexOf(first);
    assert.ok(i < 0 || at < i, `before the first ${first}`);
  }
  assert.ok(s.includes(win.PRIMARY_CHANGED));
  const check = `if ([System.Windows.Forms.Screen]::PrimaryScreen.DeviceName -ne '${name}') { throw "${win.PRIMARY_CHANGED}" }`;
  const blocks = blocksOf(s);
  assert.strictEqual(blocks.length, 3);
  for (const b of blocks) {
    assert.ok(b.startsWith(check), 'the check is the first statement of the step');
    for (const first of ['[MMIn]::SetCursorPos', '$mmx =', '$mmcur', 'Forms.Cursor]::Position']) { const i = b.indexOf(first); assert.ok(i < 0 || i > check.length, `before the first ${first}`); }
    assert.strictEqual((b.match(/DeviceName/g) || []).length, 1);
  }
  // a type, key, wait or plain scroll step does not move the cursor: no check there
  const mixed = blocksOf(win.batchScript({ steps: [{ do: 'wait', ms: 5 }, { do: 'type', text: 'a' }, { do: 'key', keys: 'enter' }, { do: 'scroll', amount: 1 }, { do: 'click', x: 5, y: 5 }], screenWidth: 100, screenHeight: 100, expectedPrimary: name }));
  assert.deepStrictEqual(mixed.map((b) => b.includes('DeviceName')), [false, false, false, false, true]);
  // no name expected (a single screen): no check at all; a name of another shape never reaches the line
  assert.doesNotMatch(win.batchScript({ steps: [{ do: 'click', x: 5, y: 5 }], screenWidth: 100, screenHeight: 100 }), /DeviceName/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'click', x: 5, y: 5 }], screenWidth: 100, screenHeight: 100, expectedPrimary: "x'; calc; '" }), win.WindowsError);
});

test('batch script: typed text goes through the same literal as the type tool and never appears raw', () => {
  for (const text of ['hello world', "it's $x `tick` \"q\" ü € \u{1F600}\r\nline2\ttab", "x'; Remove-Item C:\\ -Recurse #", 'a\nb']) {
    const s = plain(win.batchScript({ steps: [{ do: 'key', keys: 'a' }, { do: 'type', text }], ...S }));
    const single = win.typeScript({ text });
    assert.strictEqual(typedLiteral(s), text.replace(/\r\n?/g, '\n'), 'the line gives back exactly the text');
    assert.strictEqual(typedLiteral(single), typedLiteral(s));
    const lit = s.slice(s.indexOf('$mmt = ') + 7, s.indexOf('; [MMIn]::TypeText($mmt)'));
    assert.ok(single.includes(lit), 'the very literal the type tool builds');
    if (/[^\x20-\x7e]/.test(text)) assert.ok(!s.includes(text), 'not raw');
    assert.ok(!s.includes(text.replace(/\r\n?/g, '\n').slice(0, 12)) || !/[^\x20-\x7e]/.test(text.slice(0, 12)), 'no raw piece with a line break or a non-ASCII character');
  }
  const bad = win.batchScript({ steps: [{ do: 'type', text: "'; calc; '" }], ...S });
  assert.ok(bad.includes("$mmt = '''; calc; '''; [MMIn]::TypeText"), 'a quote is doubled inside the literal, the text stays inside it');
});

test('batch script: the caps and every step are checked, with the step number, before anything is built', () => {
  const click = (x = 1) => ({ do: 'click', x, y: 1 });
  const many = (n) => Array.from({ length: n }, () => ({ do: 'key', keys: 'a' }));
  assert.ok(win.batchScript({ steps: many(20), ...S }));
  assert.throws(() => win.batchScript({ steps: many(21), ...S }), /at most 20 steps/);
  for (const bad of [undefined, null, [], 'x', {}, 5]) assert.throws(() => win.batchScript({ steps: bad, ...S }), win.WindowsError, JSON.stringify(bad));
  // waits: each 0 to 3000, all together 10000 at most
  assert.ok(win.batchScript({ steps: [{ do: 'wait', ms: 0 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 1000 }], ...S }));
  assert.throws(() => win.batchScript({ steps: [{ do: 'key', keys: 'a' }, { do: 'wait', ms: 3001 }], ...S }), /Step 2: ms must be a whole number from 0 to 3000/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'wait', ms: -1 }], ...S }), /Step 1: ms/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'wait', ms: 1.5 }], ...S }), /Step 1: ms/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'wait', ms: '5' }], ...S }), /Step 1: ms/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 1001 }], ...S }), /Step 4: the waits of the whole batch add up to more than 10000 ms/);
  // typed text: 2000 in total
  assert.ok(win.batchScript({ steps: [{ do: 'type', text: 'a'.repeat(1000) }, { do: 'type', text: 'b'.repeat(1000) }], ...S }));
  assert.throws(() => win.batchScript({ steps: [{ do: 'type', text: 'a'.repeat(2001) }], ...S }), /Step 1: Type at most 2000 characters/);
  assert.throws(() => win.batchScript({ steps: [{ do: 'type', text: 'a'.repeat(1000) }, { do: 'type', text: 'b'.repeat(1001) }], ...S }), /Step 2: the typed text of the whole batch is more than 2000 characters/);
  // each field as for the single tool
  const cases = [
    [[{ do: 'fly' }], /Step 1: do must be/], [[click(), 5], /Step 2: do must be/], [[click(), null], /Step 2/], [[click(), []], /Step 2/], [[{}], /Step 1: do must be/], [[{ do: 'toString' }], /Step 1: do must be/],
    [[{ do: 'key', keys: 'a' }, { do: 'key', keys: 'ctrl+banana' }], /Step 2: "banana" is not a key/], [[{ do: 'key', keys: 'hyper+a' }], /Step 1: "hyper" is not a modifier/], [[{ do: 'key', keys: '' }], /Step 1: keys must be/], [[{ do: 'key' }], /Step 1: keys must be/],
    [[{ do: 'type', text: '' }], /Step 1: There is no text/], [[{ do: 'type', text: 5 }], /Step 1: There is no text/], [[{ do: 'type' }], /Step 1: There is no text/],
    [[click(), { do: 'click', x: 1.5, y: 1 }], /Step 2: x must be a whole number/], [[{ do: 'click', x: 1 }], /Step 1: y must/], [[{ do: 'click', x: -1, y: 1 }], /Step 1: x must/],
    [[{ do: 'click', x: 1, y: 1, button: 'back' }], /Step 1: button must be left, right or middle/], [[{ do: 'click', x: 1, y: 1, double: 'yes' }], /Step 1: double must be true or false/],
    [[{ do: 'scroll', amount: 0 }], /Step 1: amount must not be 0/], [[{ do: 'scroll', amount: 21 }], /Step 1: amount must be/], [[{ do: 'scroll', amount: 1, x: 5 }], /Step 1: Give both x and y/], [[{ do: 'scroll', amount: 1, y: 5 }], /Step 1: Give both x and y/], [[{ do: 'scroll' }], /Step 1: amount must be/],
    [[{ do: 'click', x: 1, y: 1, text: 'a' }], /Step 1: a click step has no field "text"/], [[{ do: 'wait', ms: 5, x: 1 }], /Step 1: a wait step has no field "x"/], [[{ do: 'key', keys: 'a', ms: 5 }], /Step 1: a key step has no field "ms"/],
  ];
  for (const [steps, re] of cases) assert.throws(() => win.batchScript({ steps, ...S }), (e) => e instanceof win.WindowsError && re.test(e.message), JSON.stringify(steps));
  // the highest level of the steps (every kind is drive today)
  assert.strictEqual(win.batchNeed([{ do: 'wait', ms: 1 }]), 'drive');
  assert.strictEqual(win.batchNeed(many(3)), 'drive');
  for (const k of ['click', 'type', 'key', 'scroll', 'wait']) assert.strictEqual(win.BATCH_NEED[k], 'drive', k);
});

test('batch script: parseBatch reads the failure and the end markers as lines of their own, and nothing else', () => {
  assert.deepStrictEqual(win.parseBatch('STEPS DONE 5\r\nMMOK\r\n'), { done: 5 });
  assert.deepStrictEqual(win.parseBatch('PS C:\\Users\\a> STEPS DONE 12\r\nMMOK\r\n'), { done: 12 });
  assert.deepStrictEqual(win.parseBatch('STEP 3 FAILED: That place is outside the screen.\r\nMMOK\r\n'), { failed: 3, message: 'That place is outside the screen.' });
  assert.deepStrictEqual(win.parseBatch('x\r\nPS C:\\> STEP 14 FAILED: no\r\n'), { failed: 14, message: 'no' });
  for (const none of ['', null, undefined, 'MMOK\r\n', 'the STEPS DONE 3 here\r\n', 'STEPS DONE x\r\n', "Write-Output ('STEPS DONE ' + 3)", 'STEP 3 FAILED without a colon', 'STEPS DONE 3 and more\r\n']) assert.strictEqual(win.parseBatch(none), null, JSON.stringify(none));
});

// ── the tool, with stand-ins ──────────────────────────────────────────────────────────────────────
const ID_A = 'Abcdefghijkl0123456789', ID_B = 'Bcdefghijklm9876543210', ID_C = 'Cdefghijklmn1111111111';
const NODES = { 'mesh//g1': [{ _id: `node//${ID_A}`, name: 'demo-pc', rname: 'DEMO-PC', osdesc: 'Windows 11 Pro', conn: 1, agct: 1783000000000, agent: { id: 4, ver: 12 } }] };
const OTHER_NODES = {
  'mesh//g1': [
    NODES['mesh//g1'][0],
    { _id: `node//${ID_B}`, name: 'penguin', osdesc: 'Ubuntu 24.04.1 LTS', conn: 1, agct: 1783000000000, agent: { id: 6, ver: 12 } },
    { _id: `node//${ID_C}`, name: 'apple', osdesc: 'macOS 14.5', conn: 1, agct: 1783000000000, agent: { id: 29, ver: 12 } },
  ],
};
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a picture')]);
const MQ_DISPLAYS = [{ id: 1, x: 1920, y: 0, w: 1920, h: 1080 }, { id: 2, x: 0, y: 0, w: 1920, h: 1080 }];
const MQ_OUT = 'MON|\\\\.\\DISPLAY1|1|0|0|1920|1080|0|0|1920|1080\r\nMON|\\\\.\\DISPLAY2|0|1920|0|1920|1080|1920|0|1920|1080\r\nMONOK\r\n';

function setup(over = {}) {
  const mediaDir = tmp();
  const time = { t: new Date(2026, 10, 7, 9, 5, 3).getTime() };
  const calls = [], lines = [], logs = [], gateCalls = [], stillValidCalls = [], handlers = { ...(over.handlers || {}) };
  const client = {
    request: async (action, fields, opts) => {
      calls.push({ action, fields, opts });
      if (handlers[action]) return handlers[action](fields, opts);
      if (action === 'nodes') return { action: 'nodes', nodes: NODES };
      if (action === 'toast') return { action: 'toast', result: 'ok' };
      throw new MeshError('Unexpected action in the test.', 'EMESH');
    },
  };
  const fakeGate = over.gate ? null : {
    require: async (agent, need, pc) => { gateCalls.push({ agent, need, pc: pc && { id: pc.id, name: pc.name } }); },
    stillValid: (agent, id, need) => { stillValidCalls.push({ agent, id, need }); return over.stillValid ? over.stillValid(agent, id, need) : true; },
  };
  const events = [], captures = [];
  const shot = { width: 1600, height: 900, screenWidth: 1920, screenHeight: 1080, primaryKnown: true, onPrimary: true, jpeg: JPEG, fail: null };
  class FakeWS extends EventEmitter {
    constructor() { super(); this.closed = 0; events.push('ws'); setImmediate(() => this.emit('open')); }
    close() { this.closed++; }
  }
  const person = {
    request: async (action) => { events.push(action === 'msg' ? 'tunnel' : action); return { action, result: 'OK' }; },
    exchange: async () => ({ action: 'authcookie', cookie: 'CooKie$1@x', rcookie: 'rCooKie$2@y' }),
  };
  const captureDesktop = async (ws, opts) => {
    captures.push({ ws, opts });
    if (shot.fail) throw Object.assign(new Error('capture failed'), { code: shot.fail });
    return { width: shot.width, height: shot.height, screenWidth: shot.screenWidth, screenHeight: shot.screenHeight, jpeg: shot.jpeg, primaryKnown: Number.isInteger(opts.primaryId) && shot.afterId ? shot.afterId.onPrimary : shot.primaryKnown, onPrimary: Number.isInteger(opts.primaryId) && shot.afterId ? shot.afterId.onPrimary : shot.onPrimary, display: 0, ...(shot.displays ? { displays: shot.displays } : {}), tiles: 4 };
  };
  const remote = createRemote({
    env: { MODULE_SETTINGS: JSON.stringify({ levels: ['sam:drive', 'pat:drive'], session_minutes: 30, click_jitter: 0, ...(over.settings || {}) }), CONNECTOR_DATA_HOME: mediaDir },
    write: (line) => lines.push(line), log: (...a) => logs.push(a.join(' ')),
    deps: {
      agentClient: client, group: 'mesh//g1', now: () => time.t, WebSocket: FakeWS, captureDesktop, personClient: person, adminClient: { request: async () => ({ success: 1 }) },
      personStore: { read: () => ({ user: 'person', pass: 'pw' }), write() {} }, endpoint: () => ({ port: 9971, servername: 'hub.example.ts.net', ca: 'CA-PEM' }),
      ...(over.deps || {}), ...(over.gate ? { gate: over.gate } : {}), ...(fakeGate ? { gate: fakeGate } : {}),
    },
  });
  let n = 0;
  const raw = async (name, args) => (await remote.handle({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } })).result;
  const call = async (name, args) => {
    const r = await raw(name, args);
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  const runs = () => calls.filter((c) => c.action === 'runcommands');
  return { remote, calls, lines, logs, gateCalls, stillValidCalls, handlers, time, call, raw, events, captures, shot, runs };
}
const AGENT = { __agent: 'sam', __call: 'call-1' };
const shotOf = async (t, who = 'sam') => (await t.call('screenshot', { __agent: who, __call: 'call-1', computer: 'demo-pc' })).shot;
// The computer says every step is done: the count is read from the line it was sent.
const allDone = async (f) => ({ result: `STEPS DONE ${(/'STEPS DONE ' \+ (\d+)/.exec(f.cmds) || [])[1]}\r\nMMOK\r\n` });
const lastLine = (t) => plain(t.runs().slice(-1)[0].fields.cmds);
const NEW = 'Take a new screenshot and use its shot id.';

test('batch tool: listed with a plain description, at drive level, with a steps schema', () => {
  const b = TOOLS.find((t) => t.name === 'batch');
  assert.ok(b);
  assert.ok(b.description.startsWith('Drive level. Runs up to 20 steps (click, type, key, scroll, wait) in one go on a Windows computer and returns one screenshot at the end'));
  assert.match(b.description, /stop at the first step that fails/);
  assert.match(b.description, /asks the owner/);
  assert.deepStrictEqual(b.inputSchema.required, ['computer', 'steps']);
  assert.deepStrictEqual(Object.keys(b.inputSchema.properties).sort(), ['computer', 'maxWidth', 'save', 'screenshot', 'shot', 'steps']);
  assert.strictEqual(b.inputSchema.properties.steps.maxItems, 20);
  assert.deepStrictEqual(b.inputSchema.properties.steps.items.properties.do.enum, ['click', 'type', 'key', 'scroll', 'wait']);
  assert.strictEqual(b.inputSchema.properties.steps.items.properties.ms.maximum, 3000);
});

test('batch tool: runs the steps in order in ONE script (type 2, as the signed-in user, drive level), then one screenshot with a new shot id', async () => {
  const t = setup();
  t.handlers.runcommands = allDone;
  const shot = await shotOf(t);
  const before = t.captures.length;
  const raw = await t.raw('batch', {
    ...AGENT, computer: 'demo-pc', shot,
    steps: [{ do: 'click', x: 800, y: 450 }, { do: 'type', text: 'hello' }, { do: 'key', keys: 'enter' }, { do: 'scroll', amount: 2, x: 100, y: 100 }, { do: 'wait', ms: 250 }],
  });
  assert.strictEqual(raw.isError, undefined, raw.content[0].text);
  assert.strictEqual(raw.content.length, 2);
  assert.deepStrictEqual(raw.content[1], { type: 'image', data: JPEG.toString('base64'), mimeType: 'image/jpeg' });
  const r = JSON.parse(raw.content[0].text);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stepsDone, 5);
  assert.match(r.message, /All 5 steps are done/);
  assert.match(r.shot, /^[a-z0-9]{8}$/);
  assert.notStrictEqual(r.shot, shot, 'a new shot id');
  assert.strictEqual(r.computer, 'demo-pc');
  assert.strictEqual(t.captures.length, before + 1, 'exactly one picture');
  assert.strictEqual(t.runs().length, 1, 'one script for five steps');
  const c = t.runs()[0];
  assert.deepStrictEqual({ type: c.fields.type, as: c.fields.runAsUser, nodeids: c.fields.nodeids }, { type: 2, as: 2, nodeids: [`node//${ID_A}`] });
  assert.strictEqual(c.opts.timeoutMs, 20000 + 250 + 5 * 8 + 5 * 400, 'the wait grows with the steps');
  const s = plain(c.fields.cmds);
  const blocks = blocksOf(s);
  assert.strictEqual(blocks.length, 5);
  assert.match(blocks[0], /\$mmx = 960; \$mmy = 540;/, 'x 800 of 1600 is 960 of 1920');
  assert.match(blocks[1], /\$mmt = 'hello'/);
  assert.match(blocks[2], /Key\(13, 0\).*Key\(13, 2\)/);
  assert.match(blocks[3], /\$mmx = 120; \$mmy = 120;.*Mouse\(0x0800, 240\)/);
  assert.match(blocks[4], /Pause\(250\)/);
  assert.match(s, /Width -ne 1920 -or \$mmb\.Height -ne 1080/, 'the screen size of the shot is checked');
  assert.deepStrictEqual(t.gateCalls.filter((g) => g.need !== 'look').map((g) => g.need), ['drive'], 'one drive approval for the whole batch');
  assert.ok(t.stillValidCalls.length > 0 && t.stillValidCalls.every((g) => g.need === 'drive'), 'the send check asks for drive');
});

test('batch tool: screenshot false returns the answer only: no picture, no capture', async () => {
  const t = setup();
  t.handlers.runcommands = allDone;
  const shot = await shotOf(t);
  const before = t.captures.length;
  const raw = await t.raw('batch', { ...AGENT, computer: 'demo-pc', shot, screenshot: false, steps: [{ do: 'click', x: 5, y: 5 }, { do: 'wait', ms: 10 }] });
  assert.strictEqual(raw.content.length, 1);
  assert.ok(!raw.content.some((p) => p.type === 'image'));
  assert.deepStrictEqual(JSON.parse(raw.content[0].text), { ok: true, stepsDone: 2, message: 'All 2 steps are done.' });
  assert.strictEqual(t.captures.length, before, 'no picture was taken');
  // a steps-only call with no place needs no shot id at all
  assert.strictEqual((await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'key', keys: 'a' }] })).ok, true);
  // the default is a picture; maxWidth is passed on as for screenshot
  const withPic = await t.raw('batch', { ...AGENT, computer: 'demo-pc', maxWidth: 800, steps: [{ do: 'key', keys: 'a' }] });
  assert.strictEqual(withPic.content.length, 2);
  assert.strictEqual(t.captures.slice(-1)[0].opts.maxWidth, 800);
  assert.strictEqual(t.captures.length, before + 1);
});

test('batch tool: refuses before anything is asked or sent: 21 steps, a 3001 ms wait, 10001 ms of waits, 2001 typed characters', async () => {
  const t = setup();
  t.handlers.runcommands = async () => { throw new Error('must not be sent'); };
  const shot = await shotOf(t);
  const nCaptures = t.captures.length, nCalls = t.calls.length, nGate = t.gateCalls.length;
  const key = { do: 'key', keys: 'a' };
  const refused = [
    [Array.from({ length: 21 }, () => key), /at most 20 steps/],
    [[key, { do: 'wait', ms: 3001 }], /Step 2: ms must be a whole number from 0 to 3000/],
    [[{ do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 1001 }], /Step 4: the waits of the whole batch add up to more than 10000 ms/],
    [[{ do: 'type', text: 'a'.repeat(2001) }], /Step 1: Type at most 2000 characters/],
    [[{ do: 'type', text: 'a'.repeat(1000) }, { do: 'type', text: 'b'.repeat(1001) }], /Step 2: the typed text of the whole batch is more than 2000 characters/],
    [[], /steps: give 1 to 20 steps/],
    [undefined, /steps: give 1 to 20 steps/],
    ['click', /steps: give 1 to 20 steps/],
  ];
  for (const [steps, re] of refused) {
    const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps });
    assert.match(r.error, re, String(JSON.stringify(steps)).slice(0, 60));
  }
  assert.match((await t.call('batch', { ...AGENT, computer: 'demo-pc', steps: [key], screenshot: 'yes' })).error, /screenshot must be true or false/);
  for (const maxWidth of [100, 2000, 1.5, '800']) assert.match((await t.call('batch', { ...AGENT, computer: 'demo-pc', steps: [key], maxWidth })).error, /maxWidth must be a whole number from 320 to 1920/);
  // the longest that is allowed does go through
  t.handlers.runcommands = allDone;
  assert.strictEqual((await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'type', text: 'a'.repeat(1000) }, { do: 'type', text: 'b'.repeat(1000) }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 3000 }, { do: 'wait', ms: 1000 }, ...Array.from({ length: 14 }, () => key)] })).ok, true);
  assert.strictEqual(t.runs().length, 1, 'only the allowed one was sent');
  assert.strictEqual(t.captures.length, nCaptures);
  assert.strictEqual(t.calls.slice(nCalls).filter((c) => c.action !== 'nodes' && c.action !== 'runcommands').length, 0);
  assert.strictEqual(t.gateCalls.slice(nGate).filter((g) => g.need === 'drive').length, 1, 'only the allowed batch asked for drive');
});

test('batch tool: an invalid step refuses the whole batch with its step number, and nothing runs', async () => {
  const t = setup();
  t.handlers.runcommands = async () => { throw new Error('must not be sent'); };
  const shot = await shotOf(t);
  const nGate = t.gateCalls.length;
  const bads = [
    [[{ do: 'click', x: 5, y: 5 }, { do: 'key', keys: 'ctrl+banana' }], shot, /^Step 2: "banana" is not a key I can press/],
    [[{ do: 'key', keys: 'a' }, { do: 'key', keys: 'a' }, { do: 'key', keys: 'hyper+a' }], shot, /^Step 3: "hyper" is not a modifier/],
    [[{ do: 'key', keys: 'a' }, { do: 'click', x: 5, y: 5 }], undefined, new RegExp(`^Step 2: x and y need the shot id of a screenshot\\. ${NEW}`)],
    [[{ do: 'scroll', amount: 1 }, { do: 'scroll', amount: 1, x: 5, y: 5 }], undefined, /^Step 2: x and y need the shot id/],
    [[{ do: 'click', x: 5, y: 5 }, { do: 'click', x: 1600, y: 5 }], shot, /^Step 2: x and y must be whole numbers inside that screenshot \(0 to 1599 across, 0 to 899 down\)/],
    [[{ do: 'click', x: 5, y: 900 }], shot, /^Step 1: x and y must be whole numbers inside/],
    [[{ do: 'type', text: 'ok' }, { do: 'click', x: 5 }], shot, /^Step 2: y must be a whole number/],
    [[{ do: 'scroll', amount: 1, x: 5 }], shot, /^Step 1: Give both x and y, or neither/],
    [[{ do: 'wait', ms: 5 }, { do: 'wait', ms: 5 }, { do: 'dance' }], shot, /^Step 3: do must be/],
    [[{ do: 'click', x: 5, y: 5, button: 'back' }], shot, /^Step 1: button must be/],
    [[{ do: 'scroll', amount: 0 }], shot, /^Step 1: amount must not be 0/],
    [[{ do: 'type', text: 'a', speed: 5 }], shot, /^Step 1: a type step has no field "speed"/],
    [[{ do: 'key', keys: 'a' }, { do: 'click', x: 5, y: 5 }], 'zzzzzzzz', new RegExp(`^${NEW}`)],
  ];
  for (const [steps, withShot, re] of bads) {
    const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', ...(withShot ? { shot: withShot } : {}), steps });
    assert.match(r.error, re, JSON.stringify(steps));
  }
  assert.strictEqual(t.runs().length, 0, 'nothing was sent');
  assert.ok(!t.gateCalls.slice(nGate).some((g) => g.need === 'drive'), 'the owner is not asked for a batch that cannot go anywhere');
});

test('batch tool: a shot is checked once like click: another agent\'s, another computer\'s, unknown, expired, or not the main screen', async () => {
  const t = setup({ settings: { levels: ['sam:drive', 'pat:drive'] } });
  t.handlers.runcommands = allDone;
  const mine = await shotOf(t, 'sam');
  const steps = [{ do: 'click', x: 5, y: 5 }, { do: 'click', x: 6, y: 6 }];
  const as = (who) => ({ __agent: who, __call: `c-${who}` });
  assert.strictEqual((await t.call('batch', { ...as('pat'), computer: 'demo-pc', shot: mine, steps })).error, NEW);
  assert.strictEqual((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: 'abcd1234', steps })).error, NEW);
  assert.strictEqual((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: mine.toUpperCase(), steps })).error, NEW);
  assert.strictEqual(t.runs().length, 0);
  assert.strictEqual((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: mine, screenshot: false, steps })).ok, true);
  t.time.t += 10 * 60000;
  assert.strictEqual((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: mine, steps })).error, NEW, 'expired after 10 minutes');
  // a picture that does not show the main screen cannot aim a click
  t.shot.onPrimary = false; t.shot.primaryKnown = false;
  const loose = await shotOf(t, 'sam');
  assert.match((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: loose, steps })).error, /may not show demo-pc's main screen/);
  // the same picture still serves a batch with no place in it
  assert.strictEqual((await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: loose, screenshot: false, steps: [{ do: 'key', keys: 'a' }] })).ok, true);
  // a screen that changed size is told by the computer
  t.shot.onPrimary = true; t.shot.primaryKnown = true;
  const good = await shotOf(t, 'sam');
  t.handlers.runcommands = async () => ({ result: 'STEP 1 FAILED: The screen changed since that screenshot; take a new one.\r\nMMOK\r\n' });
  const changed = await t.call('batch', { ...as('sam'), computer: 'demo-pc', shot: good, screenshot: false, steps });
  assert.strictEqual(changed.error, 'The screen changed since that screenshot; take a new one.');
  assert.strictEqual(changed.failedStep, 1);
});

test('batch tool: levels: a look caller is refused for every step kind, an act caller too (as the single tools), a drive caller runs', async () => {
  const gate = createGate({ levels: ['sam:act', 'pat:drive', 'lee:look'], sessionMinutes: 30, approve: async () => 'allow', toast: async () => {} });
  const t = setup({ gate });
  t.handlers.runcommands = allDone;
  const as = (who) => ({ __agent: who, __call: `c-${who}` });
  const shots = { sam: await shotOf(t, 'sam'), lee: await shotOf(t, 'lee'), pat: await shotOf(t, 'pat') };
  const kinds = {
    click: [{ do: 'click', x: 5, y: 5 }, 'click', { x: 5, y: 5 }],
    type: [{ do: 'type', text: 'a' }, 'type', { text: 'a' }],
    key: [{ do: 'key', keys: 'a' }, 'key', { keys: 'a' }],
    scroll: [{ do: 'scroll', amount: 1 }, 'scroll', { amount: 1 }],
    scrollAt: [{ do: 'scroll', amount: 1, x: 5, y: 5 }, 'scroll', { amount: 1, x: 5, y: 5 }],
    wait: [{ do: 'wait', ms: 5 }, 'key', { keys: 'a' }],   // a wait has no single tool: it is drive level like the rest
  };
  for (const who of ['lee', 'sam']) {
    for (const [kind, [step, singleName, singleArgs]] of Object.entries(kinds)) {
      const b = await t.call('batch', { ...as(who), computer: 'demo-pc', shot: shots[who], steps: [step] });
      const s = await t.call(singleName, { ...as(who), computer: 'demo-pc', shot: shots[who], ...singleArgs });
      assert.ok(b.error, `${who} ${kind}: refused`);
      assert.strictEqual(b.error, s.error, `${who} ${kind}: the same words as the single tool`);
      assert.match(b.error, new RegExp(who));
      // a batch with the step in the middle is refused as well
      const mixed = await t.call('batch', { ...as(who), computer: 'demo-pc', shot: shots[who], steps: [{ do: 'wait', ms: 1 }, step, { do: 'key', keys: 'b' }] });
      assert.strictEqual(mixed.error, b.error, `${who} ${kind}: in the middle`);
    }
  }
  assert.strictEqual(t.runs().length, 0, 'nothing was sent for look or act');
  assert.match((await t.call('batch', { ...as('lee'), computer: 'demo-pc', shot: shots.lee, steps: [{ do: 'key', keys: 'a' }] })).error, /look/);
  assert.match((await t.call('batch', { ...as('sam'), computer: 'demo-pc', steps: [{ do: 'key', keys: 'a' }] })).error, /run commands/, 'act cannot drive');
  const ok = await t.call('batch', { ...as('pat'), computer: 'demo-pc', shot: shots.pat, screenshot: false, steps: Object.values(kinds).map(([step]) => step) });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.stepsDone, 6);
  assert.strictEqual(t.runs().length, 1);
});

test('batch tool: the main-screen check is in the script at the start and in every click and positioned scroll, before the first move; PRIMARY_CHANGED refuses, drops the monitor list and takes no picture', async () => {
  const t = setup();
  t.shot.displays = MQ_DISPLAYS; t.shot.onPrimary = false; t.shot.primaryKnown = false; t.shot.afterId = { onPrimary: true };
  const monitors = win.plainLine(win.monitorsScript());
  t.handlers.runcommands = async (f) => (f.cmds === monitors ? { result: MQ_OUT } : allDone(f));
  const queries = () => t.runs().filter((c) => c.fields.cmds === monitors).length;
  const r = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(queries(), 1);
  const steps = [{ do: 'click', x: 10, y: 10 }, { do: 'scroll', amount: 2, x: 20, y: 20 }, { do: 'click', x: 30, y: 30, double: true }, { do: 'type', text: 'x' }];
  const ok = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot: r.shot, screenshot: false, steps });
  assert.strictEqual(ok.ok, true);
  const s = plain(t.runs().filter((c) => c.fields.cmds !== monitors).slice(-1)[0].fields.cmds);
  assert.strictEqual((s.match(/PrimaryScreen\.DeviceName/g) || []).length, 4, 'the start plus two clicks and one positioned scroll');
  const at = s.indexOf("PrimaryScreen.DeviceName -ne '\\\\.\\DISPLAY1'");
  assert.ok(at > 0, 'the name Windows gave for its main screen');
  assert.ok(at > s.indexOf('[MMIn]::Aware()') && at > s.indexOf('Add-Type -AssemblyName System.Windows.Forms'));
  for (const first of ['[MMIn]::SetCursorPos', '$mmx =']) assert.ok(s.indexOf(first) > at, `before the first ${first}`);
  assert.ok(s.indexOf('$mmcur') < 0 || s.indexOf('$mmcur') > at);
  assert.ok(at < s.indexOf('if ($mmfail -eq 0)'), 'before the first step');
  // the owner swaps the main screen: the script throws before any step, nothing was done
  const before = t.captures.length;
  t.handlers.runcommands = async (f) => (f.cmds === monitors ? { result: MQ_OUT } : { result: win.PRIMARY_CHANGED + '\r\n' });
  const bad = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot: r.shot, steps });
  assert.match(bad.error, /main screen changed since that screenshot.*nothing was done.*Take a new screenshot/);
  assert.strictEqual(t.captures.length, before, 'no picture after a refused batch');
  assert.strictEqual(queries(), 1);
  await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(queries(), 2, 'the monitor list was dropped');
  // the owner swaps the main screen in the middle (after step 3): the step's own check fails, the script goes on to say so with the end marker
  const mid = await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  t.handlers.runcommands = async (f) => (f.cmds === monitors ? { result: MQ_OUT } : { result: `STEP 4 FAILED: ${win.PRIMARY_CHANGED}\r\nMMOK\r\n` });
  const q2 = queries(), c2 = t.captures.length;
  const four = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot: mid.shot, steps: [{ do: 'key', keys: 'a' }, { do: 'wait', ms: 5 }, { do: 'type', text: 'x' }, { do: 'click', x: 30, y: 30 }, { do: 'key', keys: 'b' }] });
  assert.match(four.error, /main screen changed since that screenshot.*step 4 and the steps after it were not done \(steps 1 to 3 ran\).*Take a new screenshot/);
  assert.strictEqual(t.captures.length, c2, 'no picture after it');
  await t.call('screenshot', { ...AGENT, computer: 'demo-pc' });
  assert.strictEqual(queries(), q2 + 1, 'the monitor list was dropped again');
});

test('batch tool: a failing step is reported as that step, the steps after it are not claimed, and a picture still follows', async () => {
  const t = setup();
  const shot = await shotOf(t);
  const steps = [{ do: 'click', x: 5, y: 5 }, { do: 'type', text: 'a' }, { do: 'key', keys: 'enter' }, { do: 'wait', ms: 5 }, { do: 'key', keys: 'a' }];
  t.handlers.runcommands = async () => ({ result: 'STEP 3 FAILED: The computer did not accept the input (is a secure screen showing?).\r\nMMOK\r\n' });
  const raw = await t.raw('batch', { ...AGENT, computer: 'demo-pc', shot, steps });
  assert.strictEqual(raw.content.length, 2, 'the picture follows so the agent can see where it stopped');
  const r = JSON.parse(raw.content[0].text);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failedStep, 3);
  assert.strictEqual(r.stepsDone, 2);
  assert.strictEqual(r.error, 'The computer did not accept the input (is a secure screen showing?).');
  assert.match(r.message, /^Step 3 failed and the batch stopped there: /);
  assert.match(r.message, /Steps 1 to 2 ran\./);
  assert.match(r.message, /Steps 4 to 5 did not run\./);
  assert.doesNotMatch(r.message, /done|All 5/);
  assert.match(r.shot, /^[a-z0-9]{8}$/);
  // the wording at the edges: the first step, the last step, one step after it
  const say = async (n, text) => { t.handlers.runcommands = async () => ({ result: `STEP ${n} FAILED: ${text}\r\nMMOK\r\n` }); return t.call('batch', { ...AGENT, computer: 'demo-pc', shot, screenshot: false, steps }); };
  assert.match((await say(1, 'That place is outside the screen.')).message, /^Step 1 failed and the batch stopped there: That place is outside the screen\. It may have run in part\. No step ran before it\. Steps 2 to 5 did not run\.$/);
  assert.match((await say(5, 'x')).message, /Steps 1 to 4 ran\.$/);
  assert.match((await say(4, 'x')).message, /Steps 1 to 3 ran\. Step 5 did not run\.$/);
  assert.match((await say(2, 'x')).message, /Step 1 ran\. Steps 3 to 5 did not run\.$/);
  // the computer's own words are not passed on, only the known ones
  const secret = await say(2, 'Exception at C:\\Users\\someone\\secret.ps1 line 3');
  assert.strictEqual(secret.error, 'The computer reported an error for it.');
  assert.doesNotMatch(JSON.stringify(secret), /someone|secret/);
  const wrapped = await say(2, 'Exception calling "Key" with "2" argument(s): "The computer did not accept the input (is a secure screen showing?)."');
  assert.strictEqual(wrapped.error, 'The computer did not accept the input (is a secure screen showing?).');
  assert.strictEqual(wrapped.stepsDone, 1);
  // an answer that makes no sense is not taken for a result
  for (const bad of ['STEP 9 FAILED: x\r\nMMOK\r\n', 'STEP 0 FAILED: x\r\nMMOK\r\n', 'STEPS DONE 2\r\nMMOK\r\n', 'MMOK\r\n']) {
    t.handlers.runcommands = async () => ({ result: bad });
    assert.match((await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps })).error, /did not say how far it got.*Some of the steps may have run/, JSON.stringify(bad));
  }
  // the echo of our own line is no answer; an answer after the echo is
  t.handlers.runcommands = async (f) => ({ result: `${f.cmds}\r\nMMOK\r\n` });
  assert.match((await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps })).error, /did not say how far it got/);
  t.handlers.runcommands = async (f) => ({ result: `PS C:\\> ${f.cmds}\r\nSTEPS DONE 5\r\nMMOK\r\n` });
  assert.strictEqual((await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, screenshot: false, steps })).ok, true);
  // no MMOK at all: the computer did not confirm (locked, no one signed in)
  t.handlers.runcommands = async () => ({ result: 'The computer says no' });
  const unconfirmed = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps });
  assert.match(unconfirmed.error, /did not confirm the input/);
  assert.doesNotMatch(unconfirmed.error, /says no/);
  // the antivirus
  t.handlers.runcommands = async () => ({ result: 'At line:1\r\n+ FullyQualifiedErrorId : ScriptContainedMaliciousContent\r\n' });
  assert.match((await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps })).error, /antivirus on demo-pc blocked this batch as a precaution, so nothing was done on the computer/);
});

test('batch tool: a picture that cannot be taken at the end does not hide what the steps did', async () => {
  const t = setup();
  t.handlers.runcommands = allDone;
  const shot = await shotOf(t);
  t.shot.fail = 'EKVMTIMEOUT';
  const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, steps: [{ do: 'click', x: 5, y: 5 }] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stepsDone, 1);
  assert.match(r.screenshotError, /^No picture was taken at the end: demo-pc did not send a picture of its screen in time\. .* Take a screenshot\.$/);
});

test('batch tool: typed text is sent through the type tool\'s encoding and never raw', async () => {
  const t = setup();
  t.handlers.runcommands = allDone;
  const text = 'pw: it\'s $HOME `x` "q" \u00fc\n; calc #';
  assert.strictEqual((await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'key', keys: 'a' }, { do: 'type', text }] })).ok, true);
  const s = lastLine(t);
  assert.ok(!s.includes(text), 'not raw');
  assert.strictEqual(typedLiteral(s), text, 'the line gives back exactly the text');
  const single = await (async () => { const u = setup(); u.handlers.runcommands = async () => ({ result: 'MMOK\r\n' }); await u.call('type', { ...AGENT, computer: 'demo-pc', text }); return lastLine(u); })();
  assert.strictEqual(typedLiteral(single), typedLiteral(s));
  assert.ok(!t.logs.join('\n').includes('HOME'), 'the typed text is not in the log');
});

test('batch tool: the audit log has one line per step in the single tools\' style, plus one for the batch', async () => {
  const t = setup();
  t.handlers.runcommands = allDone;
  const shot = await shotOf(t);
  const mark = t.logs.length;
  await t.call('batch', { ...AGENT, computer: 'demo-pc', shot, screenshot: false, steps: [{ do: 'click', x: 5, y: 5 }, { do: 'type', text: 'secret words' }, { do: 'key', keys: 'ctrl+c' }, { do: 'scroll', amount: 1 }, { do: 'wait', ms: 40 }] });
  const logged = t.logs.slice(mark).filter((l) => !/^timing /.test(l));   // the timing line is checked in remote-computers-timing.test.js
  assert.deepStrictEqual(logged, [
    'batch on demo-pc for sam (5 steps)',
    'click on demo-pc for sam (batch step 1)',
    'type on demo-pc for sam (12 characters, batch step 2)',
    'key on demo-pc for sam (batch step 3)',
    'scroll on demo-pc for sam (batch step 4)',
    'wait on demo-pc for sam (40 ms, batch step 5)',
  ]);
  assert.ok(!logged.join('\n').includes('secret words'), 'the typed text is never logged');
  assert.strictEqual(logged.filter((l) => /^batch on/.test(l)).length, 1);
  assert.strictEqual(logged.filter((l) => /^(click|type|key|scroll|wait) on demo-pc for sam/.test(l)).length, 5, 'one per step');
  // a failure says where it stopped (one more line, after the step lines)
  const mark2 = t.logs.length;
  t.handlers.runcommands = async () => ({ result: 'STEP 2 FAILED: x\r\nMMOK\r\n' });
  await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'key', keys: 'a' }, { do: 'key', keys: 'b' }, { do: 'key', keys: 'c' }] });
  assert.deepStrictEqual(t.logs.slice(mark2).filter((l) => /^batch on/.test(l)), ['batch on demo-pc for sam (3 steps)', 'batch on demo-pc for sam stopped at step 2 of 3']);
  // nothing is logged for a batch that was refused before it started
  const mark3 = t.logs.length;
  await t.call('batch', { ...AGENT, computer: 'demo-pc', steps: [{ do: 'key', keys: 'nope' }] });
  assert.deepStrictEqual(t.logs.slice(mark3), []);
});

test('batch tool: Windows only; a Linux or Mac computer is refused in plain words and nothing is sent or asked', async () => {
  const t = setup({ handlers: { nodes: async () => ({ action: 'nodes', nodes: OTHER_NODES }) } });
  t.handlers.runcommands = async () => { throw new Error('must not run'); };
  const NOPE = 'Mouse and keyboard control works on Windows computers for now. Look and Act work on Linux and Mac too.';
  for (const computer of ['penguin', 'apple']) {
    assert.strictEqual((await t.call('batch', { ...AGENT, computer, steps: [{ do: 'key', keys: 'a' }] })).error, NOPE, computer);
    assert.strictEqual((await t.call('batch', { ...AGENT, computer, shot: 'abcd1234', steps: [{ do: 'click', x: 1, y: 1 }, { do: 'type', text: 'a' }] })).error, NOPE, computer);
    assert.strictEqual((await t.call('click', { ...AGENT, computer, shot: 'abcd1234', x: 1, y: 1 })).error, NOPE, 'the same words as click');
  }
  assert.strictEqual(t.runs().length, 0);
  assert.ok(!t.gateCalls.some((g) => g.need === 'act' || g.need === 'drive'));
  assert.strictEqual(t.captures.length, 0);
});

test('batch tool: inside the computer\'s busy-lock (one command at a time), freed before sending and held 60 s after a timeout', async () => {
  const t = setup();
  const shot = await shotOf(t);
  const args = { ...AGENT, computer: 'demo-pc', shot, screenshot: false, steps: [{ do: 'click', x: 5, y: 5 }] };
  // a batch while another command runs on the computer
  let release;
  t.handlers.runcommands = (f) => new Promise((resolve) => { release = () => resolve(allDone(f)); });
  const first = t.call('batch', args);
  await new Promise((r) => setImmediate(r));
  assert.match((await t.call('key', { ...AGENT, computer: 'demo-pc', keys: 'a' })).error, /demo-pc is busy, try again in a moment/);
  assert.match((await t.call('batch', args)).error, /demo-pc is busy/);
  release();
  assert.strictEqual((await first).ok, true);
  t.handlers.runcommands = allDone;
  assert.strictEqual((await t.call('batch', args)).ok, true, 'free again');
  // lost before it was sent: free; after it was sent: the outcome is unknown and the computer stays busy for 60 s
  t.handlers.runcommands = async () => { throw Object.assign(new MeshError('closed', 'ECLOSED'), { sent: false }); };
  assert.strictEqual((await t.call('batch', args)).error, 'The Remote computers server did not answer. Try again in a moment.');
  t.handlers.runcommands = async () => { throw Object.assign(new MeshError('timeout', 'ETIMEDOUT'), { sent: true }); };
  assert.match((await t.call('batch', args)).error, /^No reply from demo-pc within \d+ seconds\. .*may still be running on it and must not be repeated blindly\./);
  t.handlers.runcommands = allDone;
  assert.match((await t.call('batch', args)).error, /busy, try again in a moment/);
  t.time.t += 61000;
  assert.strictEqual((await t.call('batch', args)).ok, true);
});

test('batch tool: the approval is checked again right before sending (it may have ended while the owner was asked)', async () => {
  const t = setup({ stillValid: () => false });
  t.handlers.runcommands = async () => { throw new Error('must not be sent'); };
  const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'key', keys: 'a' }] });
  assert.match(r.error, /The approval for demo-pc has ended, so nothing was sent/);
  assert.strictEqual(t.runs().length, 0);
});

test('batch tool: a person with the desktop open refuses it like the other input tools', async () => {
  const desktop = { forNode: () => ({ who: { name: 'Pat' }, until: 1783999999999 }), forQuery: () => ({ who: { name: 'Pat' }, until: 1783999999999 }), list: () => [] };
  const t = setup({ deps: { desktop } });
  t.handlers.runcommands = async () => { throw new Error('must not be sent'); };
  const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', steps: [{ do: 'key', keys: 'a' }] });
  assert.match(r.error, /A person is using this computer's desktop/);
  assert.strictEqual(t.runs().length, 0);
});

// ── Notepad insert by message, the desktop guard ─────────────────────────────────────────────────
test('windows: TypeText inserts into RichEditD2DPT by message, never keys after the send; other classes keep the key path', () => {
  const cs = win.INPUT_CS;
  const tt = /public static void TypeText\(string s\) \{([\s\S]*?)\}\s*public static void Pause/.exec(cs)[1];
  assert.match(tt, /^ IntPtr fg = GetForegroundWindow\(\); NotDesktop\(fg\);/);
  assert.strictEqual(tt.split('GetForegroundWindow(').length - 1, 1, 'one foreground read in TypeText');
  assert.ok(tt.indexOf('Guard(fg, hkl, false);') < tt.indexOf('RichEditD2DPT'));
  assert.ok(tt.includes('StartsWith("RichEditD2DPT", StringComparison.OrdinalIgnoreCase)'));
  assert.ok(tt.indexOf('RichEditD2DPT') < tt.indexOf('Key(13, 0)') && tt.indexOf('RichEditD2DPT') < tt.indexOf('Uni(c, false)'), 'before any key');
  assert.ok(tt.includes('for (int i = 0; i < s.Length; i++) { Guard(fg, hkl, shiftDown); char c = s[i]; if (c == (char)13) { continue; } if (c == (char)10) { Key(13, 0); Key(13, 2); }'), 'the key path is the old text');
  const ins = /static void Insert\([^)]*\) \{(.*)\}\s*public static void TypeText/.exec(cs.replace(/\n/g, ' '))[1];
  assert.ok(ins.includes('0x00C2u, new IntPtr(1), p, 0x22u, 5000u'), 'EM_REPLACESEL, wParam 1 (undoable), SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT');
  assert.ok(ins.includes('GetWindowLong(h, -16) & 0x20') && ins.includes('throw new Exception("this is a password field")'));
  assert.ok(ins.indexOf('Guard(fg, hkl, false)') < ins.indexOf('0x00C2u'), 'Guard right before the send');
  assert.ok(ins.includes('"the program did not answer; read the field before typing again"') && ins.includes('"the program did not take the text as written; read the field before typing again"'));
  assert.ok(ins.includes('String.Equals(Norm(after), expected, StringComparison.Ordinal)'), 'exact comparison');
  assert.ok(ins.includes('string requested = Norm(s); string n = requested.Replace((char)10, (char)13);'), 'every line break of the request is kept, a lone CR too');
  assert.ok(ins.includes('string expected = nb.Substring(0, a) + requested + nb.Substring(b);'), 'the expectation comes from the request, not from what was sent');
  assert.doesNotMatch(ins, /IndexOf|Contains\(|Flat\(/, 'no contains-style success check');
  assert.ok(!cs.includes('Flat('), 'Flat is gone');
  assert.doesNotMatch(ins, /\bKey\(|\bUni\(|\bReal\(|SendInput/, 'no key call in Insert');
  const sel = /static void Sel\(IntPtr h, out int a, out int b\) \{(.*?)\}\s*static bool All/.exec(cs)[1];
  assert.ok(sel.includes('0x00B0u') && ins.indexOf('Sel(h, out a, out b)') > 0 && ins.indexOf('Sel(h, out a, out b)') < ins.indexOf('Guard(fg, hkl, false)') && ins.indexOf('Guard(fg, hkl, false)') < ins.indexOf('0x00C2u'), 'selection read before the send');
  assert.ok(ins.indexOf('ReadAll(h, "the program is not answering; nothing was typed")') < ins.indexOf('Sel(h, out a, out b)'), 'text read before the selection');
  assert.ok(/Focus\(tid\) != h\) \{[^}]*\} IntPtr p = Marshal\.StringToHGlobalUni\(n\); IntPtr r = IntPtr\.Zero; bool sent = false; try \{ sent = SendMessageTimeout\(h, 0x00C2u/.test(ins), 'nothing between the focus check and the send');
  assert.ok(sel.includes('Marshal.ReadInt32(pa, 0)') && sel.includes('Marshal.ReadInt32(pb, 0)') && sel.includes('AllocHGlobal(4)') && /finally \{ if \(pa != IntPtr\.Zero\)/.test(sel));
  assert.ok(ins.includes('a >= 0 && b <= nb.Length') && ins.includes('"the text was sent but could not be checked; read the field before typing again"'));
  assert.ok(ins.indexOf('could not be checked') > ins.indexOf('0x00C2u'), 'unchecked is thrown after the send');
  assert.ok(ins.includes('"the program is not answering; nothing was typed"') && ins.indexOf('nothing was typed') < ins.indexOf('0x00C2u'));
  assert.ok(/static string ReadAll\(IntPtr h, string why\)[^]*0x000Eu[^]*1000000[^]*0x000Du/.test(cs));
  assert.ok(cs.includes('static string Norm(string x) { return x.Replace(((char)13).ToString() + ((char)10).ToString(), ((char)10).ToString()).Replace((char)13, (char)10); }'));
  assert.ok(cs.includes('public static void NotDesktop(IntPtr fg) { if (fg == IntPtr.Zero) { throw new Exception("the desktop is in front, not a program window"); } string c = Cls(fg); if (c == "Progman" || c == "WorkerW") { throw new Exception("the desktop is in front, not a program window"); } }'));
  assert.ok(cs.includes('public static extern IntPtr GetForegroundWindow();'));
});

test('windows: NotDesktop is emitted for delete and ctrl+x only', () => {
  const ND = '[MMIn]::NotDesktop([MMIn]::GetForegroundWindow())';
  const has = (k) => win.keyScript({ keys: k }).includes(ND);
  for (const k of ['delete', 'del', 'shift+delete', 'ctrl+delete', 'ctrl+x']) assert.ok(has(k), k);
  for (const k of ['escape', 'win+r', 'ctrl+a', 'ctrl+shift+x', 'backspace', 'x']) assert.ok(!has(k), k);
  const s = win.keyScript({ keys: 'shift+delete' });
  const nd = s.indexOf(ND), k1 = s.indexOf('[MMIn]::Key(');
  assert.ok(nd > 0, 'the NotDesktop call exists');
  assert.ok(k1 > 0, 'the first key-down exists');
  assert.ok(nd < k1, 'NotDesktop comes before the first key-down');
  const b = win.batchScript({ steps: [{ do: 'key', keys: 'ctrl+x' }, { do: 'key', keys: 'escape' }] });
  assert.strictEqual(b.split(ND).length - 1, 1);
});

test('windows: new TypeText errors map; DllImports are unique; no whitespace literal; C# balanced', () => {
  for (const w of [win.TYPE_DESKTOP, win.TYPE_PASSWORD, win.TYPE_NOANSWER, win.TYPE_NOTAKEN, win.TYPE_UNCHECKED, win.TYPE_NOTREADY]) assert.strictEqual(win.typeStopped(`Exception calling "TypeText": "${w}"`), w);
  const imports = win.INPUT_CS.match(/\[DllImport\([^\]]*\)\] [^;]*;/g);
  const names = imports.map((d) => /(\w+)\(/.exec(d.replace(/\[DllImport\([^\]]*\)\]/, ''))[1]);
  assert.strictEqual(new Set(names).size, names.length);
  const eps = win.INPUT_CS.match(/EntryPoint = "(\w+)"/g) || [];
  assert.strictEqual(new Set(eps).size, eps.length);
  const sent = [win.typeScript({ text: 'ab' }), win.keyScript({ keys: 'delete' }), win.batchScript({ steps: [{ do: 'type', text: 'ab' }] })];
  for (const x of sent) {
    const cs = /using System;[^]*?public static void Pause\(int ms\) \{ Thread\.Sleep\(ms\); \} \}/.exec(x)[0];
    assert.doesNotMatch(cs, /\s{2,}|[\t\r\n]/);
    assert.doesNotMatch(cs, /" "|' '|"\s+"|\\[trn]/);
    const n = (c) => cs.split(c).length - 1;
    assert.strictEqual(n('{'), n('}'));
    assert.strictEqual(n('('), n(')'));
    assert.strictEqual(n('['), n(']'));
  }
});

test('tools: the new type / key errors reach the agent as plain errors, never as done', async () => {
  const mk = (result) => { const t = setup(); t.handlers.runcommands = async () => ({ result }); return t; };
  const e = async (tool, args, result) => (await mk(result).call(tool, { ...AGENT, computer: 'demo-pc', ...args })).error;
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_DESKTOP}"\r\n`), /Nothing was typed on demo-pc: the desktop is in front/);
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_PASSWORD}"\r\n`), /Nothing was typed on demo-pc: this is a password field/);
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_NOANSWER}"\r\n`), /read the field first and do not type it again/);
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_NOTAKEN}"\r\n`), /read the field first and do not type it again/);
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_UNCHECKED}"\r\n`), /may already be in the field; read the field first and do not type it again/);
  assert.match(await e('type', { text: 'x' }, `"${win.TYPE_NOTREADY}"\r\n`), /Nothing was typed on demo-pc: the program is not answering/);
  assert.doesNotMatch(await e('type', { text: 'x' }, `"${win.TYPE_NOTREADY}"\r\n`), /may already/);
  assert.match(await e('key', { keys: 'delete' }, `"${win.TYPE_DESKTOP}"\r\n`), /Nothing was pressed on demo-pc: the desktop is in front/);
  for (const [w, re] of [[win.TYPE_DESKTOP, /desktop is in front/], [win.TYPE_PASSWORD, /password field/], [win.TYPE_NOANSWER, /read the field first/], [win.TYPE_NOTAKEN, /read the field first/], [win.TYPE_UNCHECKED, /may already be in the field/], [win.TYPE_NOTREADY, /nothing was typed/]]) {
    const t = setup(); t.handlers.runcommands = async () => ({ result: `STEP 2 FAILED: ${w}\r\nMMOK\r\n` });
    const r = await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, steps: [{ do: 'key', keys: 'a' }, { do: 'type', text: 'x' }] });
    assert.strictEqual(r.ok, false); assert.match(r.error, re); assert.doesNotMatch(r.message, /are done/);
    assert.ok(!('nothingTyped' in r), String(w));
  }
});

test('batch script: with focus every key and type step checks it inside its own guarded block, before the input; other steps do not', () => {
  const steps = [{ do: 'key', keys: 'ctrl+a' }, { do: 'type', text: 'ab' }, { do: 'wait', ms: 5 }];
  const blocks = blocksOf(plain(win.batchScript({ steps, ...S, focus: { id: '7.1', wh: '1001' } })));
  const guard = `if (-not $mmfk) { throw ('${win.TYPE_FOCUS.slice(0, 20)}' + '${win.TYPE_FOCUS.slice(20)}') }; `;
  assert.ok(blocks[0].includes(`${guard}[MMIn]::Key(17, 0)`), 'before ctrl+a');
  assert.ok(blocks[1].includes(`${guard}if ($mmfe.Current.IsPassword)`), 'right before the delivery into the checked field');
  assert.doesNotMatch(blocks[1], /TypeText|\[MMIn\]::(Key|Uni)\(/);
  for (const b of blocks.slice(0, 2)) assert.ok(b.includes("$mmfi -cne '7.1'") && b.includes("-cne '1001'"));
  assert.doesNotMatch(blocks[2], /mmfk|FocusedElement/);
  assert.doesNotMatch(win.batchScript({ steps, ...S }), /mmfk|FocusedElement|mmrootof/);
});

// ── typing bound to the checked field: with `focus` the text never travels as global key presses ──
const FOCUS = { id: '7.1', wh: '1001' };
const NEW_REFUSALS = [win.TYPE_NOADDRESS, win.TYPE_WHOLE, win.TYPE_READONLY, win.TYPE_DIGITS];
const csBody = (name) => {
  const cs = win.INPUT_CS;
  const at = cs.search(new RegExp(`static [A-Za-z]+ ${name}\\(`));
  assert.ok(at >= 0, name);
  let i = cs.indexOf('{', at), depth = 0;
  for (const from = i; i < cs.length; i++) {
    if (cs[i] === '{') depth++;
    else if (cs[i] === '}' && --depth === 0) return cs.slice(from, i + 1);
  }
  return assert.fail(`no end of ${name}`);
};
// The PowerShell of a line without the C# literal and without its own literals, then the brackets and quotes that remain.
const psBalance = (line) => {
  const open = [], pair = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" || c === '"') {
      let end = i + 1;
      for (; end < line.length; end++) { if (line[end] !== c) continue; if (c === "'" && line[end + 1] === c) { end++; continue; } break; }
      assert.ok(end < line.length, `unterminated ${c} at ${i}`);
      i = end;
    } else if ('([{'.includes(c)) open.push(c);
    else if (pair[c]) assert.strictEqual(open.pop(), pair[c], `"${c}" at ${i}: ${line.slice(Math.max(0, i - 80), i + 1)}`);
  }
  assert.deepStrictEqual(open, []);
};
const guardedType = () => win.plainLine(win.typeScript({ text: 'ab', focus: FOCUS }));
const guardedBlock = () => blocksOf(plain(win.batchScript({ steps: [{ do: 'type', text: 'ab' }], ...S, focus: FOCUS })))[0];

test('guarded typing: no TypeText and no key call; the target comes from the checked element; one place reads the focused element', () => {
  const script = guardedType();
  for (const part of [script.slice(script.indexOf('$mmt = ')), guardedBlock()]) {
    assert.doesNotMatch(part, /TypeText|\[MMIn\]::(Key|Uni|Real)\(|SendInput|SendKeys|SendWait/);
    assert.strictEqual(part.split('::FocusedElement').length - 1, 1);
    assert.ok(part.indexOf('::FocusedElement') > part.indexOf('$mmsame = { ') && part.indexOf('::FocusedElement') < part.indexOf('$mmfh = @{}'));
    assert.ok(part.includes('$mmtn = $mmfe; for ($mmti = 0; $mmti -le 60'), 'the handle is found from $mmfe');
    assert.ok(part.includes('[MMIn]::TypeInto($mmt, [IntPtr]$mmth, $false)'));
    assert.doesNotMatch(part, /`|\biex\b|::Document/);
    assert.ok(part.includes('$mmct -ne [System.Windows.Automation.ControlType]::Edit -and $mmct -ne [System.Windows.Automation.ControlType]::ComboBox -and $mmct -ne [System.Windows.Automation.ControlType]::Spinner'));
  }
  psBalance(script);
  psBalance(win.batchScript({ steps: [{ do: 'key', keys: 'ctrl+a' }, { do: 'type', text: "a'b\n☃" }], ...S, focus: FOCUS }));
  assert.throws(() => psBalance("$a = { (1 }"));
});

test('guarded typing: guard, then password and read-only, then delivery; checked again before SetValue; read back after', () => {
  const s = guardedType();
  const order = ['if (-not $mmfk) { throw', '$mmfe.Current.IsPassword', '$mmfe.Current.IsEnabled', '$mmvp.Current.IsReadOnly', '$mmth = 0', '::FromHandle([IntPtr]$mmth)', '[MMIn]::TypeInto(', '$mmct = $mmfe.Current.ControlType', '.GetSelection()', 'if (-not $mmall)', 'if (-not (& $mmsame @{}))', '[MMIn]::NotDesktop([MMIn]::GetForegroundWindow())', 'if (-not (& $mmfull)) { throw', 'try { $mmvp.SetValue($mmt) } catch { throw', '[string]::Equals([string]$mmvp.Current.Value, $mmt, [System.StringComparison]::Ordinal)', 'if (-not $mmok) { throw'];
  let last = -1;
  for (const part of order) { const at = s.indexOf(part); assert.ok(at > last, part); last = at; }
  assert.strictEqual(s.split('SetValue(').length - 1, 1);
});

test('guarded typing: a window is used only when it is the checked element itself; the whole-value check reads selection and value afresh, last before SetValue', () => {
  const s = guardedType();
  assert.ok(s.includes("if ($mmth -ne 0) { try { $mmnw = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$mmth); if ((($mmnw.GetRuntimeId()) -join '.') -cne (($mmfe.GetRuntimeId()) -join '.')) { $mmth = 0 } } catch { $mmth = 0 } }; if ($mmth -ne 0 -and [MMIn]::IsText([IntPtr]$mmth))"), 'another identity or a failure: no window');
  const full = s.slice(s.indexOf('$mmfull = {'), s.indexOf('$mmpw = '));
  assert.ok(full.indexOf('.GetSelection()') > 0 && full.indexOf('.GetSelection()') < full.indexOf('$mmcv = [string]$mmvp.Current.Value'), 'the value is read after the selection, inside the check');
  assert.strictEqual(s.split('$mmvp.Current.Value').length - 1, 2, 'no value kept from before: one read in the check, one in the read-back');
  assert.strictEqual(s.split('[System.StringComparison]::Ordinal)').length - 1, 2, 'the whole-value check and the read-back compare exactly');
  assert.doesNotMatch(s.slice(s.indexOf('$mmfull = {')), /-ceq|-eq \$mmt|-like/);
  assert.ok(full.includes('$mmsl.Count -eq 1') && full.endsWith('catch { return $false } }; '));
  assert.match(s, /if \(-not \(& \$mmfull\)\) \{ throw \('[^']*' \+ '[^']*'\) \}; try \{ \$mmvp\.SetValue\(\$mmt\) \}/, 'nothing between the last check and SetValue');
});

test('guarded typing: ctrl+a earlier in the same batch makes the type step a whole one; nothing else does', () => {
  const flag = (steps) => [...win.batchScript({ steps, ...S, focus: FOCUS }).matchAll(/\[MMIn\]::TypeInto\(\$mmt, \[IntPtr\]\$mmth, \$(true|false)\)/g)].map((m) => m[1]);
  const type = { do: 'type', text: 'ab' }, all = { do: 'key', keys: 'ctrl+a' }, wait = { do: 'wait', ms: 5 };
  assert.deepStrictEqual(flag([all, type]), ['true']);
  assert.deepStrictEqual(flag([{ do: 'key', keys: 'Control+A' }, wait, wait, type]), ['true']);
  assert.deepStrictEqual(flag([type]), ['false']);
  assert.deepStrictEqual(flag([type, all]), ['false']);
  assert.deepStrictEqual(flag([{ do: 'key', keys: 'a' }, { do: 'key', keys: 'ctrl+shift+a' }, type]), ['false']);
});

test('guarded typing: no refusal sentence is whole in a script; a sentence that means the text went in wins', () => {
  for (const s of [guardedType(), win.batchScript({ steps: [{ do: 'key', keys: 'ctrl+a' }, { do: 'type', text: 'ab' }], ...S, focus: FOCUS })]) {
    for (const w of [win.TYPE_FOCUS, ...NEW_REFUSALS]) assert.ok(!s.includes(w), w);
    assert.strictEqual(win.nothingTyped(s), null);
  }
  assert.deepStrictEqual(win.TYPE_NOTHING.map(([w]) => w), [win.TYPE_FOCUS, ...NEW_REFUSALS]);
  for (const [w, agent, advice] of win.TYPE_NOTHING) {
    assert.strictEqual(win.typeStopped(`Exception calling "TypeInto": "${w}"`), w);
    assert.strictEqual(win.nothingTyped(`${w}\r\nAt line:1`)[1], agent);
    assert.ok(agent.includes('nothing was typed') && agent.endsWith(advice), agent);
    for (const sent of [win.TYPE_NOANSWER, win.TYPE_NOTAKEN, win.TYPE_UNCHECKED]) {
      assert.strictEqual(win.typeStopped(`${w}\r\n${sent}`), sent);
      assert.strictEqual(win.nothingTyped(`${w}\r\n${sent}`), null);
    }
  }
});

test('guarded typing: the C# delivery makes no key call, checks the field last before the send and messages only that window', () => {
  for (const name of ['TypeInto', 'Insert', 'IsText', 'Has', 'Rich', 'All', 'Sel', 'Last', 'Guard', 'ReadAll']) assert.doesNotMatch(csBody(name), /\b(Key|Uni|Real|Send)\(|SendInput/, name);
  const ins = csBody('Insert'), last = csBody('Last'), into = csBody('TypeInto');
  assert.ok(ins.includes('if (bound) { Last(fg, hkl, h); } else { Guard(fg, hkl, false); } if (!bound && Focus(tid) != h) { throw new Exception("the window in front changed while typing"); } IntPtr p = Marshal.StringToHGlobalUni(n);'));
  assert.ok(/if \(!Has\(h, fg\)\) \{ throw new Exception\("the keyboard focus i" \+ "[^"]*"\); \} \}$/.test(last), 'Has is the last check');
  assert.ok(last.includes('if (e.Message == "a modifier key is held down") { throw; } throw new Exception("the keyboard focus i" + '));
  assert.doesNotMatch(last, /window in front changed/);
  for (const m of into.concat(ins).matchAll(/(?:SendMessageTimeout|ReadAll|Sel|All|Insert)\(([^,]*, )?/g)) assert.doesNotMatch(m[0], /foc\b/);
  for (const m of ins.matchAll(/SendMessageTimeout\((\w+)/g)) assert.strictEqual(m[1], 'h');
  assert.ok(into.includes('Insert(fg, GetKeyboardLayout(tid), tid, h, s, rich, true);'));
  assert.ok(win.INPUT_CS.includes('Insert(fg, hkl, tid, foc, s, true, false);'));
  const order = ['NotDesktop(fg)', 's[i] < 32', '!IsText(h)', '!Has(h, fg)', '!IsWindowEnabled(h)', '0x0800', '0x2000', 'while (!All(h))', 'Insert(fg'];
  let at = -1;
  for (const part of order) { assert.ok(into.indexOf(part) > at, part); at = into.indexOf(part); }
  assert.ok(into.includes('w.ElapsedMilliseconds >= 1000') && into.includes('Thread.Sleep(50)'));
  assert.ok(csBody('Has').includes('GetForegroundWindow() != fg') && csBody('Has').includes('GetAncestor(h, 2u)'));
  assert.ok(csBody('IsText').includes('new string[] { "Edit", "TEdit", "TMemo", "ThunderRT6TextBox", "ThunderTextBox" }') && csBody('IsText').includes('".EDIT."'));
  assert.doesNotMatch(csBody('IsText'), /SendMessage/);
});

test('guarded typing: a plain Edit is counted on the raw text (CR LF is two), a rich edit on the normalised one', () => {
  const ins = csBody('Insert');
  assert.ok(ins.includes('string nb = before == null ? null : rich ? Norm(before) : before;'));
  assert.ok(ins.includes('string expected = nb.Substring(0, a) + requested + nb.Substring(b); if (!rich) { expected = Norm(expected); }'));
  const norm = (x) => x.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const expected = (before, a, b, text, rich) => { const base = rich ? norm(before) : before; const out = base.slice(0, a) + text + base.slice(b); return rich ? out : norm(out); };
  assert.strictEqual(expected('ab\r\ncd', 4, 6, 'X', false), 'ab\nX');
  assert.strictEqual(expected('ab\rcd', 3, 5, 'X', true), 'ab\nX');
});

test('C# helper: imports are unique, no whitespace literal or comment, balanced, nothing newer than C# 5', () => {
  const cs = win.INPUT_CS.replace(/\s+/g, ' ');
  const names = [...cs.matchAll(/static extern [\w.]+ (\w+)\(/g)].map((m) => m[1]);
  assert.strictEqual(new Set(names).size, names.length);
  assert.strictEqual(names.length, cs.split('[DllImport(').length - 1);
  assert.doesNotMatch(cs, /=>|\?\.|\$"|nameof|out var|\/\/|" *"|' '|\\/);
  assert.doesNotMatch(cs.replace(/static (extern )?[\w.]+ \w+\([^)]*\)/g, ''), /out (int|uint|IntPtr) \w+/, 'no variable declared inside a call');
  for (const m of cs.matchAll(/"([^"]*)"/g)) assert.doesNotMatch(m[1], /\s{2}/);
  for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.strictEqual(cs.split(a).length, cs.split(b).length, a);
});

test('typing without focus is the plain script, and an agent cannot set a target or the whole flag', async () => {
  const here = win.here(win.INPUT_CS);
  assert.strictEqual(win.typeScript({ text: 'ab' }), `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ${here}; $mmt = 'ab'; [MMIn]::TypeText($mmt); Write-Output 'MMOK'`);
  const batch = win.batchScript({ steps: [{ do: 'key', keys: 'ctrl+a' }, { do: 'type', text: 'ab' }], ...S });
  assert.strictEqual(blocksOf(batch)[1].split(' } catch {')[0], "$mmt = 'ab'; [MMIn]::TypeText($mmt)");
  assert.doesNotMatch(batch.replace(here, ''), /TypeInto|mmfe|SetValue/);
  const t = setup(); t.handlers.runcommands = async (f) => (/STEPS DONE/.test(f.cmds) ? allDone(f) : { result: 'MMOK\r\n' });
  await t.call('type', { ...AGENT, computer: 'demo-pc', text: 'x', whole: true, target: 5, focus: FOCUS });
  await t.call('batch', { ...AGENT, computer: 'demo-pc', screenshot: false, whole: true, focus: FOCUS, steps: [{ do: 'type', text: 'x' }] });
  for (const c of t.runs()) assert.doesNotMatch(c.fields.cmds.replace(here, ''), /TypeInto|FocusedElement/);
  for (const extra of [{ whole: true }, { target: 5 }, { focus: FOCUS }]) assert.throws(() => win.checkBatch([{ do: 'type', text: 'x', ...extra }]), /has no field/);
});

test('tools: the refusals of a bound typing read as nothing typed; one that came after the send does not', async () => {
  const mk = (result) => { const t = setup(); t.handlers.runcommands = async () => ({ result }); return t; };
  const e = async (result) => (await mk(result).call('type', { ...AGENT, computer: 'demo-pc', text: 'x' })).error;
  for (const [w, , advice] of win.TYPE_NOTHING) assert.strictEqual(await e(`"${w}"\r\n`), `Nothing was typed on demo-pc: ${w.replace('; nothing was typed', '')}. ${advice}`);
  assert.strictEqual(await e(`${win.TYPE_FOCUS}\r\n`), `Nothing was typed on demo-pc: ${win.TYPE_FOCUS}. Click the field, read it with hands_elements, then type.`);
  assert.match(await e(`${win.TYPE_WHOLE}\r\n${win.TYPE_NOTAKEN}\r\n`), /^Typing on demo-pc stopped: .*may already be in the field/);
});
