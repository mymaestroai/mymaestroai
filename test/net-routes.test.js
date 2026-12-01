'use strict';
// lib/net/routes.js with fake requests: off -> 404 everywhere; on -> admin session only; step-up on confirm and confirm-live.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const routes = require(path.join(__dirname, '..', 'lib', 'net', 'routes'));
const { isAdminSession } = require(path.join(__dirname, '..', 'lib', 'access'));

const ALL = [
  ['GET', '/api/net/pair'],
  ['POST', '/api/net/pair/open'],
  ['POST', '/api/net/pair/redeem'],
  ['POST', '/api/net/pair/confirm'],
  ['POST', '/api/net/pair/cancel'],
  ['POST', '/api/net/confirm-live'],
  ['GET', '/api/net/anything-else'],
];

const admin = { id: 'u1', login: 'boss', role: 'admin' };
const who = {
  admin: { hubIdentKind: 'user', hubUser: admin },
  token: { hubIdentKind: 'token', hubToken: { id: 't1' }, hubUser: admin },
  service: { hubIdentKind: 'service', hubService: true, hubUser: admin },
  member: { hubIdentKind: 'user', hubUser: { id: 'u2', login: 'guest', role: 'member' } },
  link: { hubIdentKind: 'user', hubUser: { id: 'lk-aaaaaa', login: 'peer', role: 'link' } },
  pendingTotp: { hubIdentKind: 'user', hubPendingTotp: true, hubUser: admin },
  nobody: {},
};

function world({ on = true, pairingError = null, stillAdmin } = {}) {
  const calls = [];
  const rec = (name, v) => async (...a) => { calls.push([name, ...a]); if (pairingError) throw pairingError; return v; };
  const net = {
    pairing: {
      open: rec('open', { windowId: 'w1', code: 'ABCD-EFGH-JKMN', invites: ['mmnet://192.0.2.7:47414/ABCD-EFGH-JKMN'], expiresAt: 1 }),
      redeem: rec('redeem', { state: 'exchanging', role: 'dialer' }),
      confirm: rec('confirm', { state: 'waiting-peer', role: 'listener' }),
      cancel: rec('cancel', { state: 'cancelled', role: 'listener' }),
      status: () => { calls.push(['status']); return { state: 'idle', role: null }; },
    },
    confirmLive: rec('confirmLive', { restored: ['lk-abcdef'] }),
    status: () => { calls.push(['netStatus']); return { on: true, binding: 'ok', links: [], connections: [] }; },
  };
  const steps = [];
  const accountStepUp = (user, b, ip) => { steps.push({ user, b, ip }); return b && b.password === 'right' ? null : 'That password is not right.'; };
  let bodyReads = 0;
  const ctx = (req) => ({
    pathname: req.url, isAdminSession, accountStepUp, net, isOn: () => on, ...(stillAdmin ? { stillAdmin } : {}),
    readBody: async () => { bodyReads++; return req.bodyText === undefined ? '' : req.bodyText; },
    jsonResponse: (res, code, data) => { res.code = code; res.data = data; },
  });
  const call = async (method, url, kind = 'admin', body) => {
    const req = { method, url, headers: {}, socket: { remoteAddress: '198.51.100.9' }, ...who[kind] };
    if (body !== undefined) req.bodyText = typeof body === 'string' ? body : JSON.stringify(body);
    const res = {};
    const handled = await routes.handle(req, res, ctx(req));
    return { handled, res };
  };
  return { calls, steps, call, bodyReads: () => bodyReads };
}

test('switch off: every path under /api/net/ is 404 not_found, even for an admin session, before anything else', async () => {
  const w = world({ on: false });
  for (const kind of ['admin', 'token', 'service', 'member', 'link', 'nobody']) {
    for (const [method, url] of ALL) {
      const { handled, res } = await w.call(method, url, kind, { password: 'right' });
      assert.strictEqual(handled, true, `${kind} ${url}`);
      assert.strictEqual(res.code, 404, `${kind} ${method} ${url}`);
      assert.deepStrictEqual(res.data, { error: 'not_found' });
    }
  }
  assert.deepStrictEqual(w.calls, [], 'nothing was called');
  assert.strictEqual(w.steps.length, 0, 'no step-up was tried');
  assert.strictEqual(w.bodyReads(), 0, 'no body was read');
});

test('paths outside /api/net/ are not handled', async () => {
  const w = world();
  for (const url of ['/api/netx', '/api/network', '/api/modules', '/']) {
    const { handled, res } = await w.call('GET', url);
    assert.strictEqual(handled, false, url);
    assert.strictEqual(res.code, undefined);
  }
});

test('switch on: token, service, member, link-account, pending-two-factor and anonymous requests are 403', async () => {
  const w = world();
  for (const kind of ['token', 'service', 'member', 'link', 'pendingTotp', 'nobody']) {
    for (const [method, url] of ALL.slice(0, 6)) {
      const { handled, res } = await w.call(method, url, kind, { password: 'right' });
      assert.strictEqual(handled, true);
      assert.strictEqual(res.code, 403, `${kind} ${method} ${url}`);
      assert.ok(!res.data.stepUp, 'not a step-up answer');
    }
  }
  assert.deepStrictEqual(w.calls, []);
  assert.strictEqual(w.steps.length, 0);
});

test('confirm and confirm-live need the step-up: none or a wrong password is 403 with stepUp:true; a right one is 200', async () => {
  for (const url of ['/api/net/pair/confirm', '/api/net/confirm-live']) {
    const w = world();
    let r = await w.call('POST', url, 'admin');
    assert.strictEqual(r.res.code, 403);
    assert.strictEqual(r.res.data.stepUp, true);
    assert.strictEqual(typeof r.res.data.error, 'string');
    r = await w.call('POST', url, 'admin', { password: 'wrong', code: '123456' });
    assert.strictEqual(r.res.code, 403);
    assert.strictEqual(r.res.data.stepUp, true);
    assert.deepStrictEqual(w.calls, [], 'nothing was confirmed');
    r = await w.call('POST', url, 'admin', { password: 'right', code: '123456' });
    assert.strictEqual(r.res.code, 200);
    assert.strictEqual(r.res.data.ok, true);
    assert.deepStrictEqual(w.calls.map((c) => c[0]), [url.endsWith('confirm-live') ? 'confirmLive' : 'confirm']);
    assert.strictEqual(w.steps.length, 3);
    assert.strictEqual(w.steps[2].user, admin);
    assert.deepStrictEqual(w.steps[2].b, { password: 'right', code: '123456' });
    assert.strictEqual(w.steps[2].ip, '198.51.100.9');
  }
});

test('open, status, redeem and cancel work for an admin session and pass the body on', async () => {
  const w = world();
  let r = await w.call('POST', '/api/net/pair/open', 'admin', { minutes: 5, addresses: ['203.0.113.4'], kind: 'device', name: 'Phone' });
  assert.strictEqual(r.res.code, 200);
  assert.strictEqual(r.res.data.code, 'ABCD-EFGH-JKMN');
  assert.deepStrictEqual(w.calls[0], ['open', { minutes: 5, addresses: ['203.0.113.4'], kind: 'device', name: 'Phone' }]);
  r = await w.call('GET', '/api/net/pair', 'admin');
  assert.strictEqual(r.res.code, 200);
  assert.strictEqual(r.res.data.state, 'idle');
  r = await w.call('POST', '/api/net/pair/redeem', 'admin', { invite: 'mmnet://192.0.2.7:47414/ABCD-EFGH-JKMN', name: 'Laptop' });
  assert.strictEqual(r.res.code, 200);
  assert.deepStrictEqual(w.calls[2], ['redeem', { invite: 'mmnet://192.0.2.7:47414/ABCD-EFGH-JKMN', name: 'Laptop' }]);
  r = await w.call('POST', '/api/net/pair/cancel', 'admin');
  assert.strictEqual(r.res.code, 200);
  assert.strictEqual(w.steps.length, 0, 'these four need no step-up');
});

test('bad requests: unknown path 404, wrong method 405, too big 413, not JSON 400', async () => {
  const w = world();
  assert.strictEqual((await w.call('GET', '/api/net/nope', 'admin')).res.code, 404);
  assert.deepStrictEqual((await w.call('GET', '/api/net/nope', 'admin')).res.data, { error: 'not_found' });
  assert.strictEqual((await w.call('GET', '/api/net/pair/open', 'admin')).res.code, 405);
  assert.strictEqual((await w.call('POST', '/api/net/pair', 'admin')).res.code, 405);
  assert.strictEqual((await w.call('POST', '/api/net/pair/open', 'admin', 'x'.repeat(16 * 1024 + 1))).res.code, 413);
  assert.strictEqual((await w.call('POST', '/api/net/pair/open', 'admin', '{not json')).res.code, 400);
  assert.strictEqual((await w.call('POST', '/api/net/pair/open', 'admin', '[1]')).res.code, 400);
  assert.deepStrictEqual(w.calls, []);
});

test('pairing errors are answered in plain words with a status', async () => {
  const busy = Object.assign(new Error('A pairing is already going on. Finish or cancel it first.'), { code: 'busy' });
  const w = world({ pairingError: busy });
  const r = await w.call('POST', '/api/net/pair/open', 'admin', { kind: 'device' });
  assert.strictEqual(r.res.code, 409);
  assert.strictEqual(r.res.data.error, 'A pairing is already going on. Finish or cancel it first.');
  const w2 = world({ pairingError: Object.assign(new Error('/secret/path/leak'), { code: 'EACCES' }) });
  const r2 = await w2.call('POST', '/api/net/pair/open', 'admin', { kind: 'device' });
  assert.strictEqual(r2.res.code, 500);
  assert.ok(!JSON.stringify(r2.res.data).includes('/secret'), 'an unknown error says nothing about its inside');
});

test('confirm passes the exchange id and fingerprint on (after the step-up); a stale one is 409 in plain words', async () => {
  const w = world();
  const r = await w.call('POST', '/api/net/pair/confirm', 'admin', { password: 'right', code: '123456', exchangeId: 'abc123', fingerprint: 'AAAA BBBB' });
  assert.strictEqual(r.res.code, 200);
  assert.deepStrictEqual(w.calls[0], ['confirm', { exchangeId: 'abc123', fingerprint: 'AAAA BBBB' }]);
  // no step-up: nothing reaches pairing
  const w2 = world();
  const no = await w2.call('POST', '/api/net/pair/confirm', 'admin', { password: 'wrong', exchangeId: 'abc123', fingerprint: 'x' });
  assert.strictEqual(no.res.code, 403);
  assert.deepStrictEqual(w2.calls, []);
  // stale
  const stale = Object.assign(new Error('That pairing is no longer the one on screen. Look at the fingerprint again.'), { code: 'stale' });
  const w3 = world({ pairingError: stale });
  const s = await w3.call('POST', '/api/net/pair/confirm', 'admin', { password: 'right', exchangeId: 'old', fingerprint: 'x' });
  assert.strictEqual(s.res.code, 409);
  assert.strictEqual(s.res.data.error, 'That pairing is no longer the one on screen. Look at the fingerprint again.');
  assert.strictEqual(s.res.data.code, 'stale');
});

test('GET /api/net/status answers the core status to an admin session only, and 404 while off', async () => {
  let w = world();
  let r = await w.call('GET', '/api/net/status', 'admin');
  assert.strictEqual(r.res.code, 200);
  assert.strictEqual(r.res.data.binding, 'ok');
  assert.deepStrictEqual(r.res.data.connections, []);
  for (const kind of ['token', 'service', 'member', 'link']) {
    r = await w.call('GET', '/api/net/status', kind);
    assert.strictEqual(r.res.code, 403, kind);
  }
  w = world({ on: false });
  r = await w.call('GET', '/api/net/status', 'admin');
  assert.strictEqual(r.res.code, 404);
});

test('routes: when the session is no longer an admin\'s after the body was read (stillAdmin false) every POST answers 403 Sign in again and nothing happens', async () => {
  const posts = [
    ['/api/net/pair/open', { minutes: 5 }], ['/api/net/pair/redeem', { invite: 'x' }], ['/api/net/pair/confirm', { password: 'right', exchangeId: 'e', fingerprint: 'f' }],
    ['/api/net/pair/cancel', {}], ['/api/net/confirm-live', { password: 'right' }],
  ];
  for (const [url, body] of posts) {
    const seen = [];
    const w = world({ stillAdmin: (q) => { seen.push(q); return false; } });
    const r = await w.call('POST', url, 'admin', body);
    assert.strictEqual(r.res.code, 403, url);
    assert.deepStrictEqual(r.res.data, { error: 'Sign in again.' }, url);
    assert.strictEqual(w.calls.length, 0, `${url}: the net was never called`);
    assert.strictEqual(w.steps.length, 0, `${url}: no password check either`);
    assert.strictEqual(seen.length, 1, url);
    assert.strictEqual(w.bodyReads(), 1, `${url}: asked after the body was read`);
  }
  // true: the same call goes through; a throwing check counts as false; GET is not asked
  const ok = world({ stillAdmin: () => true });
  assert.strictEqual((await ok.call('POST', '/api/net/pair/cancel', 'admin', {})).res.code, 200);
  const bad = world({ stillAdmin: () => { throw new Error('x'); } });
  assert.strictEqual((await bad.call('POST', '/api/net/pair/cancel', 'admin', {})).res.code, 403);
  assert.strictEqual(bad.calls.length, 0);
  const get = world({ stillAdmin: () => false });
  assert.strictEqual((await get.call('GET', '/api/net/status')).res.code, 200);
});
