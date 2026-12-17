'use strict';
// /v1/* before the first account: refused with a plain "finish setup" message, like the rest of the hub before setup.
// Used to be open (an install with no accounts answered /v1/models and /v1/chat/completions to anyone who could reach the port).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const access = require('../lib/access');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const admin = { id: 'u1', login: 'sam', role: 'admin' };
const member = { id: 'u2', login: 'kim', role: 'member' };
const tok = { id: 't1', scopes: ['openai-api'] };
const call = (o) => access.v1Refusal({ pathname: '/v1/models', method: 'GET', ...o });

test('no accounts: GET /v1/models and POST /v1/chat/completions are refused with the setup message', () => {
  for (const [pathname, method] of [['/v1/models', 'GET'], ['/v1/chat/completions', 'POST']]) {
    const r = call({ hasUsers: false, pathname, method });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.error.type, 'setup_required');
    assert.strictEqual(r.body.error.message, 'Finish setting up your Maestro first: create the first account on the welcome page.');
  }
});

test('no accounts: a token, a user or an unidentified caller is refused too', () => {
  assert.strictEqual(call({ hasUsers: false, token: tok }).status, 401);
  assert.strictEqual(call({ hasUsers: false, user: admin, identKind: 'user' }).status, 401);
});

test('no accounts: the hub itself and the old HUB_AUTH password login still get through', () => {
  assert.strictEqual(call({ hasUsers: false, service: true }), null);
  assert.strictEqual(call({ hasUsers: false, identKind: 'legacy', user: { id: 'legacy', role: 'admin' } }), null);
});

test('with an account: unchanged (token with the scope, finished admin, the hub; not a member, not a half-signed admin, not nobody)', () => {
  assert.strictEqual(call({ hasUsers: true, token: tok }), null);
  assert.strictEqual(call({ hasUsers: true, user: admin }), null);
  assert.strictEqual(call({ hasUsers: true, service: true }), null);
  for (const o of [{}, { user: member }, { user: admin, pendingTotp: true }, { token: { id: 't2', scopes: ['chat'] } }]) {
    const r = call({ hasUsers: true, ...o });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.error, 'unauthorized');
  }
});

test('server.js: the /v1 gate goes through v1Refusal with the real hasUsers, and nothing is open without it', () => {
  const i = src.indexOf("if (route.kind === 'api') {");
  const blk = src.slice(i, i + 1200);
  assert.match(blk, /access\.v1Refusal\(\{ hasUsers: hubAuth\.hasUsers\(\), service: req\.hubService, identKind: req\.hubIdentKind/);
  assert.match(blk, /if \(v1No\) return jsonResponse\(res, v1No\.status, v1No\.body\)/);
  assert.ok(!/Open only while the hub has no accounts/.test(src));
});
