'use strict';
// Manifest fields ui / agentTurns / voice, a module's admin page (static files), the `secure` rules and the action route (lib/modules/ui).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
// lib/ comes from a throwaway copy of the install (test/helpers/isolated-install.js), so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('mod-ui-');
const L = (p) => require(path.join(ISO.lib, p));
const manifestLib = L('modules/manifest');
const ui = L('modules/ui');
const { createModules } = L('modules');

const PORT = 8123;
const base = () => ({ id: 'example-addon', name: 'Example', category: 'Test', summary: 'x', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read', save: 'write', send_it: 'send', secret_hub: 'hub', hidden: 'off' } });
const problems = (extra) => manifestLib.validateManifest({ ...base(), ...extra }, 'example-addon').problems.join(' | ');

// ── manifest fields ──
test('manifest: ui, agentTurns and voice - good values pass', () => {
  assert.strictEqual(problems({}), '');
  assert.strictEqual(problems({ ui: { page: 'ui/index.html', actions: ['pair', 'list_devices'] } }), '');
  assert.strictEqual(problems({ ui: { page: 'index.html', actions: ['a'] } }), '');
  assert.strictEqual(problems({ agentTurns: { tools: [] } }), '');
  assert.strictEqual(problems({ agentTurns: { tools: ['secret_hub'], maxConcurrent: 4, perMinute: 60 } }), '', 'a turn tool is a hub-class tool');
  assert.strictEqual(problems({ voice: true }), '');
  assert.strictEqual(problems({ voice: false }), '');
});

test('manifest: invalid ui makes the module broken, with a plain problem', () => {
  const bad = (ui_, re) => assert.match(problems({ ui: ui_ }), re, JSON.stringify(ui_));
  bad('page', /ui must be an object/);
  bad({ actions: ['a'] }, /ui\.page must be a path/);
  bad({ page: 'ui/index.txt', actions: ['a'] }, /ui\.page/);
  bad({ page: '../index.html', actions: ['a'] }, /ui\.page/);
  bad({ page: 'ui/../../x.html', actions: ['a'] }, /ui\.page/);
  bad({ page: '/etc/x.html', actions: ['a'] }, /ui\.page/);
  bad({ page: 'ui\\x.html', actions: ['a'] }, /ui\.page/);
  bad({ page: 'ui/index.html' }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: [] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['Bad'] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['1a'] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['a-b'] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['a'.repeat(42)] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['a', 'a'] }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: Array.from({ length: 33 }, (_, i) => `a${i}`) }, /ui\.actions/);
  bad({ page: 'ui/index.html', actions: ['a'], extra: 1 }, /ui\.extra: unknown field/);
  assert.strictEqual(problems({ ui: { page: 'ui/index.html', actions: Array.from({ length: 32 }, (_, i) => `a${i}`) } }), '');
  assert.strictEqual(problems({ ui: { page: 'ui/index.html', actions: ['a'.repeat(41)] } }), '');
});

test('manifest: invalid agentTurns and voice make the module broken', () => {
  assert.match(problems({ agentTurns: 'x' }), /agentTurns must be an object/);
  assert.match(problems({}).concat(problems({ agentTurns: {} })), /agentTurns\.tools must be a list/);
  assert.match(problems({ agentTurns: { tools: ['nope'] } }), /not one of the module's tools/);
  // only a hub-class tool (one no agent can reach in any other way) may be a turn tool
  for (const t of ['send_it', 'ping', 'save', 'hidden']) assert.match(problems({ agentTurns: { tools: [t] } }), /must have class hub/, t);
  assert.match(problems({ agentTurns: { tools: ['secret_hub', 'secret_hub'] } }), /different tool names/);
  assert.match(problems({ agentTurns: { tools: Array.from({ length: 17 }, (_, i) => `t${i}`) } }), /at most 16/);
  assert.match(problems({ agentTurns: { tools: [], maxConcurrent: 5 } }), /maxConcurrent/);
  assert.match(problems({ agentTurns: { tools: [], maxConcurrent: 0 } }), /maxConcurrent/);
  assert.match(problems({ agentTurns: { tools: [], maxConcurrent: 1.5 } }), /maxConcurrent/);
  assert.match(problems({ agentTurns: { tools: [], perMinute: 61 } }), /perMinute/);
  assert.match(problems({ agentTurns: { tools: [], perMinute: '30' } }), /perMinute/);
  assert.match(problems({ agentTurns: { tools: [], other: 1 } }), /agentTurns\.other: unknown field/);
  assert.match(problems({ voice: 'yes' }), /voice must be true or false/);
  assert.match(problems({ voice: 1 }), /voice must be true or false/);
  // a tool named like an object prototype member is not "one of the module's tools"
  assert.match(problems({ agentTurns: { tools: ['constructor'] } }), /not one of the module's tools/);
});

// ── helpers: a fake response and request ──
function fakeRes() {
  const r = { status: null, headers: null, body: undefined, headersSent: false, ended: false };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; r.headersSent = true; };
  r.end = (b) => { r.body = b; r.ended = true; };
  r.json = () => JSON.parse(String(r.body));
  return r;
}
const admin = { id: 'u1', role: 'admin', name: 'owner' };
function fakeReq({ method = 'GET', url = '/', user = admin, kind = 'user', service = false, token = null, pending = false, headers = {}, body, remote = '127.0.0.1', encrypted = false } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Readable.from(chunks);
  Object.assign(req, { method, url, headers, hubUser: user, hubIdentKind: kind, hubService: service, hubToken: token, hubPendingTotp: pending, socket: { remoteAddress: remote, encrypted } });
  return req;
}
const isAdmin = (u) => !!u && u.role === 'admin';

// ── secure() ──
const loop = (extra = {}) => ({ host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}`, ...extra });
const sec = (headers, { remote = '127.0.0.1', encrypted = false, trustedProxies = [] } = {}) => ui.secure({ headers, socket: { remoteAddress: remote, encrypted } }, { port: PORT, trustedProxies });

test('secure: TLS at the hub\'s own listener', () => {
  assert.strictEqual(sec({}, { remote: '203.0.113.9', encrypted: true }), true);
  assert.strictEqual(sec({}, { remote: '203.0.113.9' }), false);
});

test('secure: the hub\'s own computer needs loopback, the exact Host and Origin, and no forwarding header', () => {
  assert.strictEqual(sec(loop()), true);
  for (const host of [`localhost:${PORT}`, `[::1]:${PORT}`, `127.0.0.1:${PORT}`]) assert.strictEqual(sec({ host, origin: `http://${host}` }), true, host);
  assert.strictEqual(sec(loop(), { remote: '::1' }), true);
  assert.strictEqual(sec(loop(), { remote: '::ffff:127.0.0.1' }), true);
  assert.strictEqual(sec(loop({ 'sec-fetch-site': 'same-origin' })), true);
  // refusals
  assert.strictEqual(sec(loop(), { remote: '198.51.100.7' }), false, 'not loopback');
  assert.strictEqual(sec({ host: `127.0.0.1:${PORT}` }), false, 'missing Origin');
  assert.strictEqual(sec({ host: `127.0.0.1:${PORT}`, origin: 'null' }), false);
  assert.strictEqual(sec(loop({ origin: `https://127.0.0.1:${PORT}` })), false, 'Origin must be exactly http://<host>');
  assert.strictEqual(sec(loop({ origin: `http://localhost:${PORT}` })), false, 'Origin must match the Host');
  assert.strictEqual(sec(loop({ origin: `http://127.0.0.1:${PORT}/` })), false);
  assert.strictEqual(sec({ host: `127.0.0.1:${PORT + 1}`, origin: `http://127.0.0.1:${PORT + 1}` }), false, 'not the hub\'s own port');
  assert.strictEqual(sec({ host: '127.0.0.1', origin: 'http://127.0.0.1' }), false, 'no port');
  assert.strictEqual(sec({ host: `example-host.test:${PORT}`, origin: `http://example-host.test:${PORT}` }), false, 'not a loopback name');
  assert.strictEqual(sec({ host: `LOCALHOST:${PORT}`, origin: `http://LOCALHOST:${PORT}` }), false, 'exact match only');
  assert.strictEqual(sec(loop({ 'sec-fetch-site': 'cross-site' })), false);
  assert.strictEqual(sec(loop({ 'sec-fetch-site': 'same-site' })), false);
  assert.strictEqual(sec(loop({ 'sec-fetch-site': 'none' })), false);
  for (const h of ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'via']) {
    assert.strictEqual(sec(loop({ [h]: h === 'x-forwarded-for' || h === 'x-real-ip' ? '203.0.113.5' : 'https' })), false, h);
    assert.strictEqual(sec(loop({ [h]: '' })), false, `${h} (empty value still counts as present)`);
  }
});

test('secure: a trusted proxy counts only with x-forwarded-proto exactly https', () => {
  const tp = ['203.0.113.10', '198.51.100.20'];
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '203.0.113.10', trustedProxies: tp }), true);
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '::ffff:198.51.100.20', trustedProxies: tp }), true);
  assert.strictEqual(sec({}, { remote: '203.0.113.10', trustedProxies: tp }), false, 'without the header');
  assert.strictEqual(sec({ 'x-forwarded-proto': 'http' }, { remote: '203.0.113.10', trustedProxies: tp }), false);
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https, http' }, { remote: '203.0.113.10', trustedProxies: tp }), false);
  assert.strictEqual(sec({ 'x-forwarded-proto': 'HTTPS' }, { remote: '203.0.113.10', trustedProxies: tp }), false);
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '203.0.113.99', trustedProxies: tp }), false, 'an address that is not listed');
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '203.0.113.10', trustedProxies: [] }), false, 'default list is empty');
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '203.0.113.10' }), false);
  assert.strictEqual(sec({ 'x-forwarded-proto': 'https' }, { remote: '', trustedProxies: [''] }), false);
});

// ── static files ──
function pageFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-mod-'));
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  w('module.json', '{"secret":"manifest"}');
  w('server.js', 'server code');
  w('ui/index.html', '<!doctype html><title>x</title>');
  w('ui/app.js', 'console.log(1)');
  w('ui/style.css', 'body{}');
  w('ui/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  w('ui/pic.png', 'PNG');
  w('ui/data.json', '{"a":1}');
  w('ui/notes.txt', 'text');
  w('ui/app.js.map', 'map');
  w('ui/.hidden.js', 'hidden');
  w('ui/sub/deep.js', 'deep');
  fs.writeFileSync(path.join(dir, 'outside.js'), 'outside the ui folder');
  fs.symlinkSync(path.join(dir, 'outside.js'), path.join(dir, 'ui', 'link.js'));
  fs.symlinkSync(path.join(dir, 'server.js'), path.join(dir, 'ui', 'sub', 'out.js'));
  return dir;
}
function pageRoutes(dir, { active = true, page = 'ui/index.html', hasUi = true } = {}) {
  return ui.createUiRoutes({ uiOf: (id) => (id === 'example-addon' && hasUi ? { dir, ui: { page, actions: ['pair'] }, active } : null), request: async () => ({}), port: PORT, isAdmin });
}
const getPage = async (routes, rest, req = fakeReq()) => {
  const res = fakeRes();
  await routes.handlePage(req, res, { id: 'example-addon', rest });
  return res;
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

test('static: the page and its files come with exactly the contract headers', async () => {
  const dir = pageFolder();
  try {
    const routes = pageRoutes(dir);
    const expectTypes = { '': 'text/html; charset=utf-8', 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8', 'logo.svg': 'image/svg+xml', 'pic.png': 'image/png', 'data.json': 'application/json; charset=utf-8', 'sub/deep.js': 'text/javascript; charset=utf-8' };
    for (const [rest, type] of Object.entries(expectTypes)) {
      const res = await getPage(routes, rest);
      assert.strictEqual(res.status, 200, rest);
      assert.deepStrictEqual(Object.keys(res.headers).sort(), ['Cache-Control', 'Content-Length', 'Content-Security-Policy', 'Content-Type', 'X-Content-Type-Options'], rest);
      assert.strictEqual(res.headers['Content-Security-Policy'], CSP);
      assert.strictEqual(res.headers['X-Content-Type-Options'], 'nosniff');
      assert.strictEqual(res.headers['Cache-Control'], 'no-store');
      assert.strictEqual(res.headers['Content-Type'], type, rest);
      assert.strictEqual(res.headers['Content-Length'], String(Buffer.byteLength(res.body)));
    }
    assert.strictEqual((await getPage(routes, '')).body.toString(), '<!doctype html><title>x</title>');
    assert.strictEqual((await getPage(routes, 'app.js')).body.toString(), 'console.log(1)');
    // HEAD: headers, no body
    const head = await getPage(routes, 'app.js', fakeReq({ method: 'HEAD' }));
    assert.strictEqual(head.status, 200); assert.strictEqual(head.body, undefined);
    assert.strictEqual(ui.CSP, CSP);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('static: other extensions, traversal, hidden names, links and files outside the page folder are 404', async () => {
  const dir = pageFolder();
  try {
    const routes = pageRoutes(dir);
    for (const rest of ['notes.txt', 'app.js.map', '.hidden.js', '../module.json', '../server.js', '..%2fmodule.json', '%2e%2e/module.json', '%2e%2e%2fserver.js', 'sub/../../server.js', 'sub/%2e%2e/%2e%2e/module.json',
      '/etc/passwd', '//etc/passwd', 'sub//deep.js', 'sub/', 'sub', 'nope.js', 'link.js', 'sub/out.js', 'app.js%00.txt', 'app%00.js', '..\\module.json', 'sub\\deep.js', '%', 'a'.repeat(400) + '.js', './app.js', 'module.json', 'index.html/']) {
      const res = await getPage(routes, rest);
      assert.strictEqual(res.status, 404, rest);
      assert.ok(!String(res.body).includes('manifest') && !String(res.body).includes('server code') && !String(res.body).includes('outside the ui'), rest);
    }
    // a page kept in the module's own folder serves that one file only
    const root = pageRoutes(dir, { page: 'module.html' });
    fs.writeFileSync(path.join(dir, 'module.html'), '<p>root page</p>');
    assert.strictEqual((await getPage(root, '')).status, 200);
    for (const rest of ['module.json', 'server.js', 'outside.js', 'ui/app.js']) assert.strictEqual((await getPage(root, rest)).status, 404, rest);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('static: a module that is not installed and switched on, has no ui, or is unknown gives 404', async () => {
  const dir = pageFolder();
  try {
    assert.strictEqual((await getPage(pageRoutes(dir, { active: false }), '')).status, 404);
    assert.strictEqual((await getPage(pageRoutes(dir, { active: false }), 'app.js')).status, 404);
    assert.strictEqual((await getPage(pageRoutes(dir, { hasUi: false }), '')).status, 404);
    const routes = pageRoutes(dir);
    const res = fakeRes(); await routes.handlePage(fakeReq(), res, { id: 'other-module', rest: '' });
    assert.strictEqual(res.status, 404);
    // matchPage: only /modules/<id>/ui[/...]
    assert.deepStrictEqual(routes.matchPage('/modules/example-addon/ui/'), { id: 'example-addon', rest: '' });
    assert.deepStrictEqual(routes.matchPage('/modules/example-addon/ui/a/b.js'), { id: 'example-addon', rest: 'a/b.js' });
    assert.deepStrictEqual(routes.matchPage('/modules/example-addon/ui'), { id: 'example-addon', rest: null });
    assert.strictEqual(routes.matchPage('/modules/example-addon/uix/'), null);
    assert.strictEqual(routes.matchPage('/modules/Example/ui/'), null);
    assert.strictEqual(routes.matchPage('/modules'), null);
    assert.strictEqual(routes.matchPage('/api/modules/example-addon/ui/'), null);
    const bare = fakeRes(); await routes.handlePage(fakeReq({ url: '/modules/example-addon/ui' }), bare, { id: 'example-addon', rest: null });
    assert.strictEqual(bare.status, 302); assert.strictEqual(bare.headers.Location, '/modules/example-addon/ui/');
    // the hub's router strips the trailing slash before matching: /modules/<id>/ui/ arrives with rest null and must be the
    // page itself, never a redirect to its own address (a loop)
    const slash = fakeRes(); await routes.handlePage(fakeReq({ url: '/modules/example-addon/ui/?x=1' }), slash, routes.matchPage('/modules/example-addon/ui'));
    assert.notStrictEqual(slash.status, 302);
    assert.strictEqual(slash.headers.Location, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('static: only a signed-in admin browser session (not a member, the hub service, a token or a half-signed-in session)', async () => {
  const dir = pageFolder();
  try {
    const routes = pageRoutes(dir);
    const cases = {
      member: fakeReq({ user: { id: 'u2', role: 'member' } }),
      'hub service': fakeReq({ user: null, kind: 'service', service: true }),
      'api token': fakeReq({ user: null, kind: 'token', token: { id: 't1' } }),
      'pending two-factor': fakeReq({ pending: true }),
      'no one': fakeReq({ user: null, kind: null }),
      'legacy login': fakeReq({ kind: 'legacy' }),
    };
    for (const [name, req] of Object.entries(cases)) { const res = await getPage(routes, 'app.js', req); assert.strictEqual(res.status, 403, name); assert.ok(!String(res.body).includes('console.log'), name); }
    assert.strictEqual((await getPage(routes, 'app.js', fakeReq({ method: 'POST' }))).status, 405);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── actions ──
function actionRig({ active = true, actions = ['pair', 'list_devices'], settings = {}, requestImpl, port = PORT } = {}) {
  const calls = [];
  const routes = ui.createUiRoutes({
    uiOf: (id) => (id === 'example-addon' ? { dir: '/nonexistent', ui: { page: 'ui/index.html', actions }, active } : null),
    request: requestImpl || (async (...a) => { calls.push(a); return { done: true }; }),
    getSetting: (k) => settings[k], port, isAdmin,
  });
  const run = async (req, name = 'pair') => { const res = fakeRes(); await routes.handleAction(req, res, { id: 'example-addon', name }); return res; };
  return { routes, calls, run };
}
const post = (body, extra = {}) => fakeReq({ method: 'POST', body, headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json' }, ...extra });

test('action: passes { name, args, user, secure } to hub/action with a 15 s limit and answers { ok, result }', async () => {
  const { run, calls } = actionRig();
  const res = await run(post({ args: { code: '123456', n: 2 } }));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json(), { ok: true, result: { done: true } });
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0], ['example-addon', 'hub/action', { name: 'pair', args: { code: '123456', n: 2 }, user: { id: 'u1', name: 'owner' }, secure: true }, { timeoutMs: 15000 }]);
  // no args -> {}; secure false from another address; user name falls back to the id
  const { run: run2, calls: calls2 } = actionRig();
  await run2(fakeReq({ method: 'POST', user: { id: 'u9', role: 'admin' }, remote: '203.0.113.5', headers: { host: 'hub.example.test', origin: 'https://hub.example.test' } }), 'list_devices');
  assert.deepStrictEqual(calls2[0][2], { name: 'list_devices', args: {}, user: { id: 'u9', name: 'u9' }, secure: false });
});

test('action: secure follows the trusted proxy setting (flat key or nested)', async () => {
  const hdr = { host: 'hub.example.test', 'x-forwarded-proto': 'https' };
  for (const settings of [{ 'modules.trustedProxies': ['203.0.113.10'] }, { modules: { trustedProxies: ['203.0.113.10'] } }]) {
    const { run, calls } = actionRig({ settings });
    await run(fakeReq({ method: 'POST', remote: '203.0.113.10', headers: hdr }));
    assert.strictEqual(calls[0][2].secure, true, JSON.stringify(settings));
    await run(fakeReq({ method: 'POST', remote: '203.0.113.11', headers: hdr }));
    assert.strictEqual(calls[1][2].secure, false);
  }
  const { run, calls } = actionRig();   // default: empty list
  await run(fakeReq({ method: 'POST', remote: '203.0.113.10', headers: hdr }));
  assert.strictEqual(calls[0][2].secure, false);
});

test('action: refuses everyone but a signed-in admin browser session', async () => {
  const { run, calls } = actionRig();
  const cases = {
    member: post({}, { user: { id: 'u2', role: 'member' } }),
    'hub service': post({}, { user: null, kind: 'service', service: true }),
    'api token': post({}, { user: null, kind: 'token', token: { id: 't1' } }),
    'token of an admin': post({}, { kind: 'token', token: { id: 't1' } }),
    'pending two-factor': post({}, { pending: true }),
    'no one': post({}, { user: null, kind: null }),
    'service flag on a user': post({}, { service: true }),
  };
  for (const [name, req] of Object.entries(cases)) { const res = await run(req); assert.strictEqual(res.status, 403, name); assert.ok(res.json().error, name); }
  assert.strictEqual(calls.length, 0, 'the module is never asked');
  assert.strictEqual((await run(fakeReq({ method: 'GET' }))).status, 405);
});

test('action: refuses an unknown action name, a disabled or unknown module, a module without ui', async () => {
  const { run, calls, routes } = actionRig();
  const unknown = await run(post({}), 'delete_all');
  assert.strictEqual(unknown.status, 400);
  assert.match(unknown.json().error, /not an action of this module/);
  const bad = await run(post({}), 'Not-Valid');
  assert.strictEqual(bad.status, 404);
  const off = await actionRig({ active: false }).run(post({}));
  assert.strictEqual(off.status, 409);
  assert.match(off.json().error, /not installed and switched on/);
  const res = fakeRes(); await routes.handleAction(post({}), res, { id: 'other-module', name: 'pair' });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(calls.length, 0);
});

test('action: a body over 64 KiB is refused before the module is asked; exactly 64 KiB is read', async () => {
  const { run, calls } = actionRig();
  const big = JSON.stringify({ args: { blob: 'x'.repeat(64 * 1024) } });
  assert.ok(big.length > 64 * 1024);
  const res = await run(post(big));
  assert.strictEqual(res.status, 413);
  assert.match(res.json().error, /too large/);
  // declared length over the cap is refused without reading
  const declared = await run(post({}, { headers: { 'content-length': String(64 * 1024 + 1) } }));
  assert.strictEqual(declared.status, 413);
  assert.strictEqual(calls.length, 0);
  const pad = '{"args":{"b":"' + 'x'.repeat(64 * 1024 - 14 - 3) + '"}}';
  assert.strictEqual(Buffer.byteLength(pad), 64 * 1024);
  const ok = await run(post(pad));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(calls.length, 1);
});

test('action: bad bodies are 400; the module\'s own refusal is 400 with its words; transport trouble is 409/502', async () => {
  assert.strictEqual((await actionRig().run(post('{not json'))).status, 400);
  assert.strictEqual((await actionRig().run(post('[1]'))).status, 400);
  assert.strictEqual((await actionRig().run(post({ args: 'x' }))).status, 400);
  assert.strictEqual((await actionRig().run(post({ args: [1] }))).status, 400);
  const fail = (e) => actionRig({ requestImpl: async () => { throw e; } }).run(post({}));
  const refused = await fail(new Error('MCP error -32000: That code is wrong.'));
  assert.strictEqual(refused.status, 400); assert.deepStrictEqual(refused.json(), { error: 'That code is wrong.' });
  assert.strictEqual((await fail(Object.assign(new Error('"example-addon" is not available.'), { code: 'ENOTAVAILABLE' }))).status, 409);
  assert.strictEqual((await fail(Object.assign(new Error('restarting'), { code: 'EBACKOFF' }))).status, 409);
  const slow = await fail(new Error('"example-addon" timed out after 15000ms.'));
  assert.strictEqual(slow.status, 502); assert.match(slow.json().error, /did not answer in time/);
  const gone = await fail(new Error('MCP process exited with code 1'));
  assert.strictEqual(gone.status, 502);
  // the action args never reach the log
  const logged = [];
  const routes = ui.createUiRoutes({ uiOf: () => ({ dir: '/x', ui: { page: 'a.html', actions: ['pair'] }, active: true }), request: async () => { throw new Error('boom'); }, port: PORT, isAdmin, log: (m) => logged.push(m) });
  await routes.handleAction(post({ args: { code: 'SECRET-123' } }), fakeRes(), { id: 'example-addon', name: 'pair' });
  assert.ok(logged.length >= 1 && logged.every(m => !m.includes('SECRET-123')));
});

// ── the modules instance: ui in detail(), uiOf() only while installed and switched on ──
test('modules: detail() carries ui and uiOf() is active only for a finished, switched-on module', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-inst-'));
  try {
    const root = path.join(dir, 'modules', 'example-addon');
    fs.mkdirSync(path.join(root, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify({ ...base(), ui: { page: 'ui/index.html', actions: ['pair'] } }));
    fs.writeFileSync(path.join(root, 'setup.json'), JSON.stringify({ steps: [{ id: 'install', type: 'install', title: 'Install' }, { id: 'done', type: 'finish', title: 'Finish' }] }));
    fs.writeFileSync(path.join(root, 'server.js'), '');
    fs.writeFileSync(path.join(root, 'ui', 'index.html'), '<p>x</p>');
    const store = [];
    const cx = { list: () => ({ connectors: store }), stop() {}, remove() {}, upsert: (s) => { const i = store.findIndex(c => c.id === s.id); const rec = { secretNames: [], agents: [], enabled: false, ...(i >= 0 ? store[i] : {}), ...s }; if (i >= 0) store[i] = rec; else store.push(rec); return rec; } };
    const mods = createModules({ root: path.join(dir, 'modules'), addonsRoot: path.join(dir, 'none'), dataDir: path.join(dir, 'd'), stateFile: path.join(dir, 'm.json'), connectorsFile: path.join(dir, 'c.json'), connectors: cx, listAgents: () => [], publish: () => {}, log: () => {} });
    assert.deepStrictEqual(mods.detail('example-addon').ui, { page: 'ui/index.html', actions: ['pair'] });
    assert.strictEqual(mods.uiOf('example-addon').active, false, 'not installed');
    assert.strictEqual(mods.uiOf('nope'), null);
    await mods.runStep('example-addon', 'install', {});
    assert.strictEqual(mods.uiOf('example-addon').active, false, 'installed, not finished');
    await mods.runStep('example-addon', 'done', {});
    const on = mods.uiOf('example-addon');
    assert.strictEqual(on.active, true);
    assert.strictEqual(on.dir, root);
    const d = mods.detail('example-addon');
    assert.ok(d.installed && d.enabled && d.ui);   // what the Modules page needs for its "Open" link
    mods.setEnabled('example-addon', false);
    assert.strictEqual(mods.uiOf('example-addon').active, false, 'switched off');
    assert.strictEqual(mods.detail('example-addon').enabled, false);
    // a broken ui makes the module broken: no page
    fs.writeFileSync(path.join(root, 'module.json'), JSON.stringify({ ...base(), ui: { page: 'ui/index.txt', actions: ['pair'] } }));
    mods.reload();
    assert.strictEqual(mods.uiOf('example-addon'), null);
    assert.strictEqual(mods.detail('example-addon').state, 'broken');
    assert.strictEqual(mods.detail('example-addon').ui, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the Modules page shows an "Open" link only for a module with ui that is installed and switched on', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'modules.html'), 'utf8');
  const fn = /function openUiLink\(m\) \{[\s\S]*?\n\}/.exec(html);
  assert.ok(fn, 'openUiLink is in modules.html');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const openUiLink = new Function('esc', `${fn[0]}; return openUiLink;`)(esc);
  const on = { id: 'example-addon', ui: { page: 'ui/index.html', actions: ['a'] }, installed: true, enabled: true, finishedAt: '2026-01-01T00:00:00Z' };
  assert.match(openUiLink(on), /<a class="open-ui" href="\/modules\/example-addon\/ui\/">Open<\/a>/);
  assert.strictEqual(openUiLink({ ...on, ui: null }), '');
  assert.strictEqual(openUiLink({ ...on, installed: false }), '');
  assert.strictEqual(openUiLink({ ...on, enabled: false }), '');
  assert.strictEqual(openUiLink({ ...on, finishedAt: null }), '');
  assert.strictEqual(openUiLink({ ...on, id: '"><script>x</script>' }), '');
  assert.match(html, /\$\{openUiLink\(m\)\}/, 'the panel head uses it');
});
