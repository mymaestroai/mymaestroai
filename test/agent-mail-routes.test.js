'use strict';
// The mailbox routes: an admin's own browser session only (a member, an access token or a service account -> 403, on GET too),
// an unknown agent -> 404, the sign-in start/poll/paste/disconnect answers, and no secret in any answer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFakeGoogle } = require('./fixtures/fake-google');
const { makeEnv, AGENTS } = require('./helpers/agent-mail-env');
const routes = require('../lib/agent-mail/routes');

const SECRET = 'route-test-secret-qq';
const ID = 'client-id-123456.apps.example.test';

async function withEnv(fn) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g, { installClient: false });   // these tests assert clientPublic() before and after setup
  try { await fn(env, g); } finally { env.cleanup(); await g.close(); }
}
function caller(env, { admin = true, local = false } = {}) {
  return (method, pathname, body) => routes.handle({
    method, pathname, req: {}, isAdminSession: () => admin, atMachine: () => local,
    readBody: async () => (body === undefined ? '' : JSON.stringify(body)),
    service: env.service, agents: () => AGENTS,
  });
}
const allRoutes = [
  ['GET', '/api/agent-mail'],
  ['POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET }],
  ['DELETE', '/api/agent-mail/client'],
  ['POST', '/api/agent-mail/agent-a/signin', {}],
  ['GET', '/api/agent-mail/agent-a/signin/0123456789abcdef'],
  ['POST', '/api/agent-mail/agent-a/signin/0123456789abcdef/paste', { address: 'x' }],
  ['POST', '/api/agent-mail/agent-a/disconnect', {}],
];

test('every route refuses a session that is not an admin\'s own (member, token, service): 403, nothing changes', async () => {
  await withEnv(async (env) => {
    env.service.store.setClient({ clientId: ID, clientSecret: SECRET });
    const notAdmin = caller(env, { admin: false });
    for (const [m, p, b] of allRoutes) {
      const r = await notAdmin(m, p, b);
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.equal(r.body.ok, false);
      assert.ok(!JSON.stringify(r.body).includes(SECRET));
    }
    assert.equal(env.service.store.clientPublic().set, true, 'the client is still there');
    assert.equal(env.service.oauth.listening(), false);
  });
});

test('an admin session is asked again after the body is read (the session may have ended meanwhile)', async () => {
  await withEnv(async (env) => {
    let calls = 0;
    const r = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/client', req: {}, isAdminSession: () => ++calls === 1, readBody: async () => JSON.stringify({ clientId: ID, clientSecret: SECRET }), service: env.service, agents: () => AGENTS });
    assert.equal(r.status, 403);
    assert.equal(env.service.store.clientPublic().set, false);
  });
});

test('an unknown agent is a 404 on every agent route; so is an unknown page; a wrong method is 405', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    for (const [m, p, b] of [
      ['POST', '/api/agent-mail/nobody/signin', {}],
      ['GET', '/api/agent-mail/nobody/signin/0123456789abcdef'],
      ['POST', '/api/agent-mail/nobody/signin/0123456789abcdef/paste', { address: 'x' }],
      ['POST', '/api/agent-mail/nobody/disconnect', {}],
      ['POST', '/api/agent-mail/..%2Fetc/disconnect', {}],
    ]) assert.equal((await admin(m, p, b)).status, 404, `${m} ${p}`);
    assert.equal((await admin('GET', '/api/agent-mail/agent-a/other')).status, 404);
    assert.equal((await admin('GET', '/api/agent-mail/agent-a/signin')).status, 405);
    assert.equal((await admin('POST', '/api/agent-mail')).status, 405);
    assert.equal(await routes.handle({ method: 'GET', pathname: '/api/elsewhere', req: {}, isAdminSession: () => true, readBody: async () => '', service: env.service, agents: () => AGENTS }), null, 'not ours');
  });
});

test('the list: client (masked), mailboxes, agents; no secret anywhere', async () => {
  await withEnv(async (env, g) => {
    const admin = caller(env);
    let r = await admin('GET', '/api/agent-mail');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.client, { set: false, clientId: '', addedAt: null });
    assert.deepEqual(r.body.agents, [{ name: 'agent-a', display: 'Agent A' }, { name: 'agent-b', display: 'Agent B' }]);
    assert.deepEqual(r.body.mailboxes, []);
    await admin('POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    const s = (await admin('POST', '/api/agent-mail/agent-a/signin', {})).body;
    const state = new URL(s.url).searchParams.get('state');
    await admin('POST', `/api/agent-mail/agent-a/signin/${s.id}/paste`, { address: `http://localhost:${env.port}/callback?state=${state}&code=good-code` });
    r = await admin('GET', '/api/agent-mail');
    assert.equal(r.body.client.set, true);
    assert.equal(r.body.client.clientId, ID.slice(-6));
    assert.equal(r.body.mailboxes.length, 1);
    assert.deepEqual(r.body.mailboxes[0], { agent: 'agent-a', display: 'Agent A', address: 'mailbox-a@example.com', mode: 'draft', approved: [], arcSenders: [], cc: [], cap: 50, status: 'connected', connectedAt: r.body.mailboxes[0].connectedAt, client: { own: false, clientId: '' } });
    const shown = JSON.stringify(r.body);
    for (const secret of [SECRET, 'at-1', 'rt-1', 'good-code']) assert.ok(!shown.includes(secret));
    assert.ok(!/secretEnc|tokenEnc|verifier/.test(shown));
    void g;
  });
});

test('sign-in start needs a client; with one it answers { id, url, finishesByItself } with the link on the sign-in host', async () => {
  await withEnv(async (env, g) => {
    const admin = caller(env);
    let r = await admin('POST', '/api/agent-mail/agent-a/signin', {});
    assert.equal(r.status, 409);
    await admin('POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    r = await admin('POST', '/api/agent-mail/agent-a/signin', {});
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['finishesByItself', 'id', 'url']);
    const u = new URL(r.body.url);
    assert.equal(u.origin + u.pathname, g.authUrl);
    assert.equal(r.body.finishesByItself, false, 'not at the machine: the pasted address is the way');
    assert.ok(!r.body.url.includes(SECRET));
    assert.deepEqual((await admin('GET', `/api/agent-mail/agent-a/signin/${r.body.id}`)).body, { state: 'waiting' });
    assert.equal((await admin('GET', `/api/agent-mail/agent-b/signin/${r.body.id}`)).body.state, 'failed', 'another agent cannot read it');
  });
});

test('at the machine the sign-in finishes by itself; mode "code" forces the pasted address; otherwise no listener', async () => {
  await withEnv(async (env) => {
    const atMachine = caller(env, { local: true });
    await atMachine('POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    let r = await atMachine('POST', '/api/agent-mail/agent-a/signin', {});
    assert.equal(r.body.finishesByItself, true);
    assert.equal(env.service.oauth.listening(), true);
    r = await atMachine('POST', '/api/agent-mail/agent-a/signin', { mode: 'code' });
    assert.equal(r.body.finishesByItself, false);
    assert.equal(env.service.oauth.listening(), false, 'the code way closes the listener');
    r = await caller(env, { local: false })('POST', '/api/agent-mail/agent-a/signin', {});
    assert.equal(r.body.finishesByItself, false);
    assert.equal(env.service.oauth.listening(), false);
  });
});

test('paste: a wrong address answers waiting with the reason; the good one finishes; a reuse is refused', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    await admin('POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    const s = (await admin('POST', '/api/agent-mail/agent-a/signin', {})).body;
    const state = new URL(s.url).searchParams.get('state');
    const paste = (address) => admin('POST', `/api/agent-mail/agent-a/signin/${s.id}/paste`, { address });
    let r = await paste(`http://localhost:${env.port}/callback?state=${'0'.repeat(32)}&code=good-code`);
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'waiting');
    assert.ok(r.body.error);
    r = await paste(`http://evil.example/callback?state=${state}&code=good-code`);
    assert.equal(r.body.state, 'waiting');
    const good = `http://localhost:${env.port}/callback?state=${state}&code=good-code`;
    r = await paste(good);
    assert.deepEqual(r.body, { state: 'done', address: 'mailbox-a@example.com' });
    assert.deepEqual((await admin('GET', `/api/agent-mail/agent-a/signin/${s.id}`)).body, { state: 'done', address: 'mailbox-a@example.com' });
    r = await paste(good);
    assert.equal(r.body.state, 'done', 'the sign-in stays done');
    assert.ok(r.body.error, 'but the reused address is refused');
    assert.equal((await admin('POST', '/api/agent-mail/agent-a/signin/not-an-id/paste', { address: good })).body.state, 'failed');
  });
});

test('disconnect removes the token and keeps the settings; the client delete is separate', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    await admin('POST', '/api/agent-mail/client', { clientId: ID, clientSecret: SECRET });
    const s = (await admin('POST', '/api/agent-mail/agent-a/signin', {})).body;
    await admin('POST', `/api/agent-mail/agent-a/signin/${s.id}/paste`, { address: `http://localhost:${env.port}/callback?state=${new URL(s.url).searchParams.get('state')}&code=good-code` });
    env.service.store.setCc('agent-a', ['always@example.org']);
    assert.equal(env.service.store.hasMailbox('agent-a'), true);
    const r = await admin('POST', '/api/agent-mail/agent-a/disconnect', {});
    assert.deepEqual(r.body, { ok: true });
    assert.equal(env.service.store.readToken('agent-a'), null);
    assert.equal(env.service.store.hasMailbox('agent-a'), false);
    assert.deepEqual(env.service.store.ccOf('agent-a'), ['always@example.org'], 'settings are kept');
    assert.equal(env.service.store.clientPublic().set, true);
  });
});
