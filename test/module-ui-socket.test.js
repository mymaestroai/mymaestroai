'use strict';
// A module's admin-page websocket (manifest ui.socket): lib/modules/ui-socket.js piped to a fake module on a unix socket,
// plus the manifest rule, the access class and the guard env. lib/ comes from a throwaway install: the real data/ is never touched.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const http = require('http');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('ui-sock-');
const L = (p) => require(path.join(ISO.lib, p));
const manifestLib = L('modules/manifest');
const access = L('access');
const { createUiSocket } = L('modules/ui-socket');
const ROOT = path.join(__dirname, '..');

const base = () => ({ id: 'example-addon', name: 'Example', category: 'Test', summary: 'x', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read' } });
const problems = (extra) => manifestLib.validateManifest({ ...base(), ...extra }, 'example-addon').problems.join(' | ');

test('manifest: ui.socket is valid with a page, refused without one or when not a boolean', () => {
  assert.strictEqual(problems({ ui: { page: 'ui/index.html', actions: ['a'], socket: true } }), '');
  assert.strictEqual(problems({ ui: { page: 'ui/index.html', actions: ['a'], socket: false } }), '');
  assert.match(problems({ ui: { actions: ['a'], socket: true } }), /ui\.socket needs ui\.page/);
  assert.match(problems({ ui: { page: 'ui/index.html', actions: ['a'], socket: 'yes' } }), /ui\.socket must be true or false/);
  assert.match(problems({ ui: { page: 'ui/index.html', actions: ['a'], other: 1 } }), /ui\.other: unknown field/);
});

test('access: the module ui websocket path is an admin page route', () => {
  assert.strictEqual(access.classifyRoute('/modules/app-rooms/ui/ws/room1', 'GET').kind, 'admin');
});

test('mcp-guard: MODULE_UI_SOCKET is set only for ui.socket modules', () => {
  const g = fs.readFileSync(path.join(ROOT, 'lib/modules/mcp-guard.js'), 'utf8');
  assert.match(g, /manifest\.ui && manifest\.ui\.socket === true\) env\.MODULE_UI_SOCKET = path\.join\(path\.resolve\(modData\), 'ui\.sock'\)/);
  assert.match(g, /delete env\.MODULE_UI_SOCKET/);
});

test('server.js: the upgrade hook asks the ui socket first, then the desktop relay', () => {
  const s = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(s, /uiSocket\(\)\.upgrade\(req, socket, head\)[\s\S]{0,200}remoteDesktop\(\)\.upgrade\(req, socket, head\)/);
});

// ── the relay against a fake module ──
const USERS = {
  admin: { id: 'u2', name: 'Sam', role: 'admin' },
  member: { id: 'u3', name: 'Ann', role: 'member' },
};

async function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(ISO.root, 'm-'));
  const sockPath = path.join(dir, 'ui.sock');
  const st = { active: true, socket: true, admins: new Set(['u2']), requests: [], mods: [], sockets: [] };
  const fake = net.createServer((c) => {
    st.mods.push(c);
    let buf = '';
    let upgraded = false;
    c.on('error', () => {});
    c.on('data', (d) => {
      if (upgraded) return c.write(d);   // echo
      buf += d.toString('latin1');
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      st.requests.push(buf.slice(0, i));
      upgraded = true;
      c.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc=\r\nSet-Cookie: evil=1\r\nX-Other: no\r\n\r\n');
      const rest = buf.slice(i + 4);
      if (rest) c.write(rest);
    });
  });
  await new Promise((r) => fake.listen(sockPath, r));
  fs.chmodSync(sockPath, 0o600);
  const ui = createUiSocket({
    identify: (req) => {
      const k = req.headers['x-test-user'];
      if (k === 'service') return { service: true };
      if (k === 'token') return { token: { id: 't' }, user: USERS.admin };
      if (k === 'totp') return { user: USERS.admin, pendingTotp: true };
      return { user: USERS[k] || null };
    },
    isAdmin: (u) => u.role === 'admin',
    stillAdmin: (id) => st.admins.has(id),
    tailnetOk: () => true,
    uiOf: (id) => (id === 'example-addon' ? { dir, ui: { page: 'ui/index.html', actions: ['a'] }, active: st.active } : null),
    manifestOf: (id) => (id === 'example-addon' ? { ui: { page: 'ui/index.html', actions: ['a'], socket: st.socket } } : null),
    dataDirOf: () => dir,
    recheckMs: 40,
    ...over,
  });
  const srv = http.createServer((q, s) => { s.writeHead(404); s.end(); });
  srv.on('upgrade', (req, socket, head) => { if (!ui.upgrade(req, socket, head)) socket.destroy(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const open = (opts = {}) => new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1');
    st.sockets.push(c);
    let buf = Buffer.alloc(0); let done = false;
    const out = { socket: c, closed: false, body: Buffer.alloc(0) };
    const fin = () => { if (done) return; done = true; const s = buf.toString('latin1'); const i = s.indexOf('\r\n\r\n'); out.head = i < 0 ? s : s.slice(0, i); out.status = Number((out.head.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]) || 0; resolve(out); };
    c.on('error', () => {});
    c.on('close', () => { out.closed = true; fin(); });
    c.on('data', (d) => {
      if (done) { out.body = Buffer.concat([out.body, d]); return; }
      buf = Buffer.concat([buf, d]);
      if (buf.indexOf('\r\n\r\n') >= 0) { const i = buf.indexOf('\r\n\r\n'); out.body = buf.subarray(i + 4); fin(); }
    });
    const h = { Host: `127.0.0.1:${port}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZQ==', 'Sec-WebSocket-Version': '13', Origin: `http://127.0.0.1:${port}`, 'X-Test-User': 'admin', Cookie: 'session=SECRET', Authorization: 'Bearer SECRET', 'Sec-WebSocket-Protocol': 'binary', 'Sec-WebSocket-Extensions': 'permessage-deflate', 'X-Forwarded-For': '1.2.3.4', ...(opts.headers || {}) };
    for (const k of opts.drop || []) delete h[k];
    c.write(`GET ${opts.path || '/modules/example-addon/ui/ws/room-1?control=1'} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
  });
  const stop = async () => { for (const c of st.sockets) c.destroy(); for (const c of st.mods) c.destroy(); ui.closeAll('example-addon'); srv.close(); fake.close(); };
  return { st, ui, open, dir, sockPath, stop, port };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('an admin session is piped to the module: whitelisted headers + X-MM-User, no cookie, both directions', async () => {
  const r = await rig();
  try {
    const c = await r.open();
    assert.strictEqual(c.status, 101, c.head);
    assert.match(c.head, /Sec-WebSocket-Accept: abc=/);
    assert.doesNotMatch(c.head, /Set-Cookie|X-Other/i, 'the module answer is filtered');
    assert.strictEqual(r.st.requests.length, 1);
    const req = r.st.requests[0];
    const lines = req.split('\r\n');
    assert.strictEqual(lines[0], 'GET /modules/example-addon/ui/ws/room-1?control=1 HTTP/1.1');
    const names = lines.slice(1).map((l) => l.split(':')[0].toLowerCase()).sort();
    assert.deepStrictEqual(names, ['connection', 'host', 'sec-websocket-extensions', 'sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version', 'upgrade', 'x-mm-user']);
    assert.ok(lines.includes('X-MM-User: u2'));
    assert.doesNotMatch(req, /cookie|authorization|SECRET|origin|x-forwarded/i);
    assert.strictEqual(r.ui.count('example-addon'), 1);
    c.socket.write('hello');
    await wait(100);
    assert.strictEqual(Buffer.concat([c.body]).toString().includes('hello') || c.body.toString() === 'hello', true, 'echo came back');
  } finally { await r.stop(); }
});

test('refused: a member, an API token, the hub service, a half-signed-in admin, no sign-in', async () => {
  const r = await rig();
  try {
    assert.strictEqual((await r.open({ headers: { 'X-Test-User': 'member' } })).status, 403);
    assert.strictEqual((await r.open({ headers: { 'X-Test-User': 'token' } })).status, 403);
    assert.strictEqual((await r.open({ headers: { 'X-Test-User': 'service' } })).status, 403);
    assert.strictEqual((await r.open({ headers: { 'X-Test-User': 'totp' } })).status, 401);
    assert.strictEqual((await r.open({ headers: { 'X-Test-User': 'nobody' } })).status, 401);
    assert.strictEqual(r.st.requests.length, 0, 'the module never saw any of them');
  } finally { await r.stop(); }
});

test('refused: wrong or missing Origin, cross-site fetch, a bad path', async () => {
  const r = await rig();
  try {
    assert.strictEqual((await r.open({ headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.strictEqual((await r.open({ drop: ['Origin'] })).status, 403);
    assert.strictEqual((await r.open({ headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.strictEqual((await r.open({ path: '/modules/example-addon/ui/ws/../x' })).status, 0, 'normalised away from the ws route: not taken, closed');
    assert.strictEqual((await r.open({ path: '/modules/example-addon/ui/ws/%2e%2e/x' })).status, 0, 'URL parsing treats it as ..');
    assert.strictEqual((await r.open({ path: '/modules/example-addon/ui/ws/' })).status, 404);
    assert.strictEqual((await r.open({ path: '/modules/example-addon/ui/ws/a%20b' })).status, 404);
    assert.strictEqual((await r.open({ path: `/modules/example-addon/ui/ws/${'a'.repeat(201)}` })).status, 404);
    assert.strictEqual((await r.open({ path: `/modules/example-addon/ui/ws/a?${'q'.repeat(400)}` })).status, 404);
    assert.strictEqual((await r.open({ path: '/modules/other-one/ui/ws/a' })).status, 404);
    assert.strictEqual(r.st.requests.length, 0);
  } finally { await r.stop(); }
});

test('refused: module not installed or off, or without ui.socket', async () => {
  const r = await rig();
  try {
    r.st.active = false;
    assert.strictEqual((await r.open()).status, 404);
    r.st.active = true; r.st.socket = false;
    assert.strictEqual((await r.open()).status, 404);
    assert.strictEqual(r.st.requests.length, 0);
  } finally { await r.stop(); }
});

test('refused: the socket is a link, group-writable, or missing', async () => {
  const r = await rig();
  try {
    fs.chmodSync(r.sockPath, 0o660);
    assert.strictEqual((await r.open()).status, 502, 'group-writable');
    fs.chmodSync(r.sockPath, 0o602);
    assert.strictEqual((await r.open()).status, 502, 'other-writable');
    fs.chmodSync(r.sockPath, 0o600);
    assert.strictEqual((await r.open()).status, 101, 'back to 0600');
    const real = path.join(r.dir, 'real.sock');
    fs.renameSync(r.sockPath, real);
    fs.symlinkSync(real, r.sockPath);
    assert.strictEqual((await r.open()).status, 502, 'a link');
    fs.unlinkSync(r.sockPath);
    assert.strictEqual((await r.open()).status, 502, 'missing');
    fs.writeFileSync(r.sockPath, 'x', { mode: 0o600 });
    assert.strictEqual((await r.open()).status, 502, 'a plain file');
  } finally { await r.stop(); }
});

test('a socket owned by someone else is refused', async () => {
  const r = await rig({ uid: process.getuid() + 12345 });
  try { assert.strictEqual((await r.open()).status, 502); } finally { await r.stop(); }
});

test('the session ending (no longer an admin, module switched off) closes the pipe', async () => {
  const r = await rig();
  try {
    const a = await r.open();
    assert.strictEqual(a.status, 101);
    r.st.admins.delete('u2');
    await wait(200);
    assert.strictEqual(a.socket.destroyed || a.closed, true, 'closed after the admin standing ended');
    assert.strictEqual(r.ui.count('example-addon'), 0);
    r.st.admins.add('u2');
    const b = await r.open();
    assert.strictEqual(b.status, 101);
    r.st.active = false;
    await wait(200);
    assert.strictEqual(b.closed || b.socket.destroyed, true, 'closed after the module went off');
  } finally { await r.stop(); }
});

test('at most 4 at once per module; a closed one frees its place', async () => {
  const r = await rig();
  try {
    const open = [];
    for (let i = 0; i < 4; i++) { const c = await r.open(); assert.strictEqual(c.status, 101); open.push(c); }
    assert.strictEqual((await r.open()).status, 429);
    open[0].socket.destroy();
    await wait(100);
    assert.strictEqual((await r.open()).status, 101);
  } finally { await r.stop(); }
});

test('an idle socket is closed', async () => {
  const r = await rig({ idleMs: 100 });
  try {
    const c = await r.open();
    assert.strictEqual(c.status, 101);
    await wait(300);
    assert.strictEqual(c.closed || c.socket.destroyed, true);
  } finally { await r.stop(); }
});

test('paths that are not the ui websocket are not taken', () => {
  const ui = createUiSocket({ identify: () => ({}), isAdmin: () => false, tailnetOk: () => true, uiOf: () => null, manifestOf: () => null, dataDirOf: () => '/nonexistent' });
  for (const u of ['/remote-desktop/x/meshrelay.ashx', '/modules/a-b/ui/index.html', '/modules/a-b/ui/wsx', '/x']) assert.strictEqual(ui.upgrade({ url: u, headers: {} }, { on() {}, end() {}, destroy() {} }, Buffer.alloc(0)), false, u);
});
