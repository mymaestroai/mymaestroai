'use strict';
// The Google client of agent mailboxes: the two boxes and a downloaded client_secret_*.json are accepted in the right shape,
// anything else is refused, and the secret is never echoed back.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFakeGoogle } = require('./fixtures/fake-google');
const { makeEnv, AGENTS } = require('./helpers/agent-mail-env');
const routes = require('../lib/agent-mail/routes');

const SECRET = 'GOCSPX-client-secret-abc';
const ID = 'client-id-123456.apps.example.test';

async function withEnv(fn) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g, { installClient: false });   // these tests assert the state before and after the client is saved
  try { await fn(env); } finally { env.cleanup(); await g.close(); }
}
const call = (env, method, pathname, body) => routes.handle({
  method, pathname, req: {}, isAdminSession: () => true, readBody: async () => (body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))),
  service: env.service, agents: () => AGENTS,
});

test('the two boxes save a client; the answer and the list never carry the secret', async () => {
  await withEnv(async (env) => {
    const r = await call(env, 'POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    const list = await call(env, 'GET', '/api/agent-mail');
    assert.equal(list.body.client.set, true);
    assert.equal(list.body.client.clientId, ID.slice(-6), 'the client id is masked to its last 6');
    assert.ok(!JSON.stringify(list.body).includes(SECRET));
    assert.equal(env.service.store.clientSecretValue().clientSecret, SECRET);
  });
});

test('a downloaded client file ("installed" shape) is accepted, as an object or as text', async () => {
  await withEnv(async (env) => {
    const file = { installed: { client_id: ID, project_id: 'p', auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', client_secret: SECRET, redirect_uris: ['http://localhost'] } };
    let r = await call(env, 'POST', '/api/agent-mail/client', { json: file });
    assert.equal(r.status, 200);
    assert.equal(env.service.store.clientSecretValue().clientId, ID);
    env.service.store.clearClient();
    r = await call(env, 'POST', '/api/agent-mail/client', { json: JSON.stringify(file) });
    assert.equal(r.status, 200);
    assert.equal(env.service.store.clientSecretValue().clientSecret, SECRET);
    assert.ok(!JSON.stringify(r.body).includes(SECRET));
  });
});

test('bad shapes are refused and nothing is stored', async () => {
  await withEnv(async (env) => {
    const bad = [
      { json: '{not json' },
      { json: '[1,2]' },
      { json: { web: { client_id: ID, client_secret: SECRET } } },
      { json: { installed: { client_id: ID } } },
      { json: { installed: { client_secret: SECRET } } },
      { json: { other: {} } },
      { clientId: ID },
      { clientSecret: SECRET },
      { clientId: 'has space', clientSecret: SECRET },
      { clientId: ID, clientSecret: 'a b' },
      { clientId: 5, clientSecret: SECRET },
      {},
    ];
    for (const b of bad) {
      const r = await call(env, 'POST', '/api/agent-mail/client', b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.equal(r.body.ok, false);
      assert.ok(typeof r.body.error === 'string' && r.body.error.length > 0);
      assert.ok(!JSON.stringify(r.body).includes(SECRET));
    }
    assert.equal(env.service.store.clientPublic().set, false);
    const notJson = await call(env, 'POST', '/api/agent-mail/client', 'this is not json');
    assert.equal(notJson.status, 400);
    const huge = await call(env, 'POST', '/api/agent-mail/client', JSON.stringify({ clientId: 'x'.repeat(70000), clientSecret: 'y' }));
    assert.equal(huge.status, 413);
  });
});

test('DELETE removes the client', async () => {
  await withEnv(async (env) => {
    await call(env, 'POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    const r = await call(env, 'DELETE', '/api/agent-mail/client');
    assert.deepEqual(r.body, { ok: true });
    assert.equal(env.service.store.clientPublic().set, false);
  });
});

test('parseClient trims the boxes', () => {
  assert.deepEqual(routes.parseClient({ clientId: ` ${ID} `, clientSecret: ` ${SECRET}\n` }), { clientId: ID, clientSecret: SECRET });
});
