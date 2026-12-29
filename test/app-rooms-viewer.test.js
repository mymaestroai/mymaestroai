'use strict';
// App rooms live view: the box bridge and helpers, the module's unix socket handler (fake rooms, no Docker), the vendored noVNC manifest.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const DIR = path.join(__dirname, '..', 'modules', 'app-rooms');
const { createViewer, parseHead, socketPathFrom, MAX_PER_ROOM } = require(path.join(DIR, 'lib', 'viewer.js'));
const S = require(path.join(DIR, 'server.js'));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'app-rooms-viewer-'));

// ── the box ──
test('roomctl bridge refuses every port but 6080 and 6081', () => {
  for (const port of ['22', '5900', '6082', '0', '6080x', '']) {
    const r = spawnSync('python3', ['-I', path.join(DIR, 'box', 'roomctl'), 'bridge', port], { encoding: 'utf8', timeout: 10000 });
    assert.strictEqual(r.status, 2, `port "${port}": ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /6080 or 6081/);
  }
  const none = spawnSync('python3', ['-I', path.join(DIR, 'box', 'roomctl'), 'bridge'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(none.status, 2);
});

test('roomctl bridge accepts 6080 (it fails to connect when nothing listens, it is not refused)', async () => {
  const r = spawnSync('python3', ['-I', path.join(DIR, 'box', 'roomctl'), 'bridge', '6080'], { encoding: 'utf8', timeout: 10000, input: '' });
  if (/Connection refused|connect/i.test(r.stdout)) assert.strictEqual(r.status, 1);
  else assert.ok(r.status === 0 || r.status === 1);
  assert.doesNotMatch(r.stdout, /must be 6080 or 6081/);
});

test('the image installs x11vnc and websockify; roomd binds every live view helper to loopback only', () => {
  const df = fs.readFileSync(path.join(DIR, 'box', 'Dockerfile'), 'utf8');
  assert.match(df, /\bx11vnc\b/);
  assert.match(df, /\bwebsockify\b/);
  const roomd = fs.readFileSync(path.join(DIR, 'box', 'roomd'), 'utf8');
  assert.match(roomd, /x11vnc -display :1 -localhost -rfbport 5900 -viewonly -shared -forever -nopw -quiet -noxdamage/);
  assert.match(roomd, /x11vnc -display :1 -localhost -rfbport 5901 -shared -forever -nopw -quiet -noxdamage/);
  assert.match(roomd, /websockify 127\.0\.0\.1:6080 127\.0\.0\.1:5900/);
  assert.match(roomd, /websockify 127\.0\.0\.1:6081 127\.0\.0\.1:5901/);
  const lines = roomd.split('\n').filter((l) => /^keep (x11vnc|websockify)/.test(l));
  assert.strictEqual(lines.length, 4);
  for (const l of lines.filter((x) => /x11vnc/.test(x))) assert.match(l, /-localhost/);
  for (const l of lines.filter((x) => /websockify/.test(x))) assert.match(l, /^keep websockify 127\.0\.0\.1:608[01] 127\.0\.0\.1:590[01]/);
  assert.doesNotMatch(roomd, /0\.0\.0\.0|\[::\]| -listen\b|websockify :\d/);
  assert.match(roomd, /x11vnc[^\n]*5900[^\n]*-viewonly/);
  assert.doesNotMatch(roomd.split('\n').find((l) => /5901/.test(l) && /x11vnc/.test(l)), /-viewonly/);
});

// ── the module's socket handler ──
function fakeBridge() {
  const calls = [];
  const rooms = {
    calls,
    async list() { return [{ id: 'office', name: 'Office', running: true }, { id: 'idle', name: 'Idle', running: false }]; },
    async bridge(id, port) {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => { child.stdout.end(); child.emit('close', 0); };
      child.received = [];
      child.stdin.on('data', (d) => child.received.push(d));
      calls.push({ id, port, child });
      return child;
    },
  };
  return rooms;
}
const REQ = (p, extra = '') => `GET ${p} HTTP/1.1\r\nHost: hub.example:3000\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: binary\r\nX-MM-User: owner1\r\n${extra}\r\n`;

async function rig() {
  const rooms = fakeBridge();
  const logs = [];
  const v = createViewer({ getRooms: () => rooms, log: (...a) => logs.push(a.join(' ')), headMs: 300 });
  const dir = tmp();
  const sock = path.join(dir, 'ui.sock');
  await v.listen(sock);
  const connect = () => new Promise((resolve, reject) => { const c = net.connect(sock, () => resolve(c)); c.on('error', reject); });
  const ask = async (text) => {
    const c = await connect();
    const chunks = [];
    c.on('data', (d) => chunks.push(d));
    c.write(text);
    return { c, text: () => Buffer.concat(chunks).toString('latin1'), closed: new Promise((r) => c.on('close', r)) };
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return { rooms, logs, v, sock, ask, wait, done: async () => { await v.close(); } };
}

test('the socket is mode 0600 and a stale socket file is replaced', async () => {
  const dir = tmp();
  const sock = path.join(dir, 'ui.sock');
  const old = net.createServer();
  await new Promise((r) => old.listen(sock, r));
  old.close();   // the file stays behind on some systems; make sure there is one
  if (!fs.existsSync(sock)) { const o2 = net.createServer(); await new Promise((r) => o2.listen(sock, r)); o2.unref(); }
  const v = createViewer({ getRooms: () => fakeBridge() });
  await v.listen(sock);
  assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o600);
  await v.close();
  // something that is not a socket is never removed
  const f = path.join(dir, 'plain');
  fs.writeFileSync(f, 'x');
  const v2 = createViewer({ getRooms: () => fakeBridge() });
  await assert.rejects(v2.listen(f), /not our socket/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'x');
});

test('control=0 goes to 6080, control=1 to 6081, the head is rewritten to the whitelist with Host 127.0.0.1', async () => {
  const t = await rig();
  try {
    const a = await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=0', 'Cookie: secret=1\r\nOrigin: https://evil.example\r\nAuthorization: Bearer x\r\nSec-WebSocket-Extensions: permessage-deflate\r\n'));
    await t.wait(150);
    const b = await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=1'));
    const c = await t.ask(REQ('/modules/app-rooms/ui/ws/office'));
    await t.wait(150);
    assert.deepStrictEqual(t.rooms.calls.map((x) => [x.id, x.port]), [['office', 6080], ['office', 6081], ['office', 6080]]);
    const head = Buffer.concat(t.rooms.calls[0].child.received).toString('latin1');
    const lines = head.split('\r\n');
    assert.strictEqual(lines[0], 'GET / HTTP/1.1');
    assert.strictEqual(lines[1], 'Host: 127.0.0.1');
    const names = lines.slice(1).filter(Boolean).map((l) => l.split(':')[0].toLowerCase()).sort();
    assert.deepStrictEqual(names, ['connection', 'host', 'sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version', 'upgrade']);
    assert.doesNotMatch(head, /secret|evil|Bearer|owner1|hub\.example|deflate/);
    assert.ok(head.endsWith('\r\n\r\n'));
    assert.ok(t.logs.includes('viewer office control=0 user=owner1'), t.logs.join('|'));
    assert.ok(t.logs.includes('viewer office control=1 user=owner1'));
    // bytes flow both ways, in order, and the connection closes when the room side ends
    t.rooms.calls[1].child.stdout.write('hello');
    await t.wait(100);
    assert.match(b.text(), /hello$/);
    b.c.write('ping');
    await t.wait(100);
    assert.match(Buffer.concat(t.rooms.calls[1].child.received).toString('latin1'), /ping$/);
    t.rooms.calls[1].child.stdout.end();
    await b.closed;
    a.c.destroy(); c.c.destroy();
  } finally { await t.done(); }
});

test('an unknown room, a stopped room, a bad path or a bad control value is a plain 404', async () => {
  const t = await rig();
  try {
    for (const p of ['/modules/app-rooms/ui/ws/nope?control=0', '/modules/app-rooms/ui/ws/idle?control=0', '/modules/app-rooms/ui/ws/office?control=2', '/modules/app-rooms/ui/ws/../office', '/other', '/modules/app-rooms/ui/ws/Office?control=0', '/modules/app-rooms/ui/ws/office?control=1&x=1']) {
      const r = await t.ask(REQ(p));
      await r.closed;
      assert.strictEqual(r.text(), 'HTTP/1.1 404 Not Found\r\n\r\n', p);
    }
    const noUpgrade = await t.ask('GET /modules/app-rooms/ui/ws/office?control=0 HTTP/1.1\r\nHost: x\r\n\r\n');
    await noUpgrade.closed;
    assert.strictEqual(noUpgrade.text(), 'HTTP/1.1 404 Not Found\r\n\r\n');
    const post = await t.ask('POST /modules/app-rooms/ui/ws/office HTTP/1.1\r\nHost: x\r\n\r\n');
    await post.closed;
    assert.strictEqual(post.text(), 'HTTP/1.1 404 Not Found\r\n\r\n');
    assert.strictEqual(t.rooms.calls.length, 0);
  } finally { await t.done(); }
});

test('an oversized head and a silent client are closed', async () => {
  const t = await rig();
  try {
    const big = await t.ask('GET /modules/app-rooms/ui/ws/office HTTP/1.1\r\nX-Pad: ' + 'a'.repeat(9000));
    await big.closed;
    assert.strictEqual(big.text(), 'HTTP/1.1 404 Not Found\r\n\r\n');
    const quiet = await t.ask('GET /modules/app-rooms/ui/ws/office HTTP/1.1\r\n');
    await quiet.closed;   // headMs is 300 in the test
    assert.strictEqual(quiet.text(), 'HTTP/1.1 404 Not Found\r\n\r\n');
    assert.strictEqual(t.rooms.calls.length, 0);
  } finally { await t.done(); }
});

test('the fifth viewer of a room is refused, and a slot frees up when one leaves', async () => {
  const t = await rig();
  try {
    assert.strictEqual(MAX_PER_ROOM, 4);
    const open = [];
    for (let i = 0; i < 4; i++) { open.push(await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=0'))); await t.wait(40); }
    await t.wait(100);
    assert.strictEqual(t.rooms.calls.length, 4);
    assert.strictEqual(t.v.viewers('office'), 4);
    const fifth = await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=0'));
    await fifth.closed;
    assert.match(fifth.text(), /^HTTP\/1\.1 503 /);
    assert.strictEqual(t.rooms.calls.length, 4);
    open[0].c.destroy();
    await t.wait(150);
    assert.strictEqual(t.v.viewers('office'), 3);
    const again = await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=0'));
    await t.wait(150);
    assert.strictEqual(t.rooms.calls.length, 5);
    for (const o of [...open, again]) o.c.destroy();
  } finally { await t.done(); }
});

test('the exec side ending closes the browser side, and the browser leaving stops the exec', async () => {
  const t = await rig();
  try {
    const a = await t.ask(REQ('/modules/app-rooms/ui/ws/office?control=0'));
    await t.wait(100);
    let killed = false;
    const child = t.rooms.calls[0].child;
    const kill = child.kill;
    child.kill = () => { killed = true; kill(); };
    a.c.destroy();
    await t.wait(100);
    assert.ok(killed);
    assert.strictEqual(t.v.viewers('office'), 0);
  } finally { await t.done(); }
});

test('parseHead and the socket path helpers', () => {
  assert.strictEqual(parseHead('GET /x HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade'), null);
  assert.deepStrictEqual({ ...parseHead(REQ('/modules/app-rooms/ui/ws/office?control=1').split('\r\n\r\n')[0]), headers: undefined }, { room: 'office', control: 1, user: 'owner1', headers: undefined });
  assert.strictEqual(socketPathFrom({ MODULE_UI_SOCKET: '/a/b.sock', MODULE_RUNTIME_DIR: '/r/x' }), '/a/b.sock');
  assert.strictEqual(socketPathFrom({ MODULE_RUNTIME_DIR: '/r/x' }), path.join('/r/x', '..', 'ui.sock'));
  assert.strictEqual(socketPathFrom({}), '');
});

test('the module hands its rooms to the viewer and listens only when it was given a socket path', async () => {
  const rooms = fakeBridge();
  const none = S.createAppRooms({ env: {}, deps: { rooms }, write: () => {}, log: () => {} });
  await none.startViewer();   // no socket path: nothing happens
  const dir = tmp();
  const sock = path.join(dir, 'ui.sock');
  const app = S.createAppRooms({ env: { MODULE_UI_SOCKET: sock }, deps: { rooms }, write: () => {}, log: () => {} });
  await app.startViewer();
  assert.ok(fs.statSync(sock).isSocket());
  await app.viewer.close();
});

test('the real rooms.js bridge takes only the two ports and never the real Docker under the test runner', async () => {
  const { createRooms } = require(path.join(DIR, 'lib', 'rooms.js'));
  const hubHome = tmp();
  const r = createRooms({ hubHome, installTag: 'abcdef123456', run: async (args) => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'Error: No such container: ' + args[args.length - 1] }), uid: 1000, gid: 1000, now: Date.now });
  assert.strictEqual(typeof r.bridge, 'function');
  await assert.rejects(() => r.bridge('office', 22), /6080 or 6081/);
  await assert.rejects(() => r.bridge('Bad id', 6080), /room id/);
  assert.strictEqual(await r.bridge('office', 6080), null);   // no container by that name
});

// ── the vendored noVNC ──
test('VERSION.json lists every vendored noVNC file with its sha256, and nothing else is there', () => {
  const root = path.join(DIR, 'ui', 'novnc');
  const v = JSON.parse(fs.readFileSync(path.join(root, 'VERSION.json'), 'utf8'));
  assert.match(v.version, /^1\.\d+\.\d+$/);
  assert.match(v.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
  const found = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name !== 'VERSION.json') found.push(path.relative(root, p).split(path.sep).join('/')); } })(root);
  assert.deepStrictEqual(found.sort(), Object.keys(v.files).sort());
  for (const [f, h] of Object.entries(v.files)) {
    assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex'), h, f);
    assert.ok(/\.js$/.test(f) || f === 'LICENSE.txt' || f === 'vendor/pako/LICENSE', `unexpected file type: ${f}`);
  }
  assert.ok(v.files['core/rfb.js'] && v.files['LICENSE.txt']);
  assert.ok(Object.keys(v.files).some((f) => f.startsWith('vendor/pako/lib/')));
});

test('the viewer page uses no inline script and only file types the module ui may serve', () => {
  const html = fs.readFileSync(path.join(DIR, 'ui', 'view.html'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  const js = fs.readFileSync(path.join(DIR, 'ui', 'view.js'), 'utf8');
  assert.match(js, /\/modules\/app-rooms\/ui\/ws\//);
  assert.match(js, /control=/);
  assert.match(js, /You will control the program directly\. Agents keep working unless you stop them\./);
  assert.match(js, /scaleViewport = true/);
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'module.json'), 'utf8'));
  assert.strictEqual(manifest.ui.socket, true);
});
