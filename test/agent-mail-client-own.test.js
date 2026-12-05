'use strict';
// A mailbox's own Google client (piece 4, part A): used for its sign-in and refresh, the install client when it has none, a change
// bumps the mailbox's gen and needs a new sign-in, the secret never shows (answers, file, log), the route guards, the plain words for
// "Google did not give the Gmail permission", and what forgetAgent / disconnect / removing the install client do with it.
// Everything runs against the stand-in Google in a throwaway folder (test/helpers/agent-mail-env): never the install's data/ folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { startFakeGoogle } = require('./fixtures/fake-google');
const { makeEnv, AGENTS } = require('./helpers/agent-mail-env');
const routes = require('../lib/agent-mail/routes');
const { createAgentMail } = require('../lib/agent-mail');

const INST_ID = 'install-client-111111.apps.example.test';
const INST_SECRET = 'install-secret-value-aa';
const OWN_ID = 'own-client-id-abcdef.apps.example.test';
const OWN_SECRET = 'own-secret-value-bb';
const PREFIX = 'Google did not give this mailbox the Gmail permission (';
const MISMATCH = 'This client belongs to a different Google account: sign in with the account that made the client, or give this mailbox its own client.';

async function withEnv(fn, opts) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g, opts);
  env.service.store.setClient({ clientId: INST_ID, clientSecret: INST_SECRET });
  try { await fn(env, g); } finally { env.cleanup(); await g.close(); }
}
const stateOf = (url) => new URL(url).searchParams.get('state');
const addr = (env, state, extra = 'code=good-code') => `http://localhost:${env.port}/callback?state=${state}&${extra}`;
const tokenCalls = (g) => g.state.requests.filter((r) => r.path === '/token');
const exchanges = (g) => tokenCalls(g).filter((r) => r.form.grant_type === 'authorization_code');
const refreshes = (g) => tokenCalls(g).filter((r) => r.form.grant_type === 'refresh_token');
async function signIn(env, agent = 'agent-a') {
  const s = await env.service.oauth.start({ agent, local: false });
  assert.ok(s.id, 'the sign-in started');
  return env.service.oauth.paste(agent, s.id, addr(env, stateOf(s.url)));
}
function caller(env, { admin = true, agents = AGENTS } = {}) {
  return (method, pathname, body) => routes.handle({
    method, pathname, req: {}, isAdminSession: () => admin, atMachine: () => false,
    readBody: async () => (body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))),
    service: env.service, agents: () => agents,
  });
}
const OWN = { clientId: OWN_ID, clientSecret: OWN_SECRET };
const expireToken = (store, agent = 'agent-a') => store.writeToken(agent, { ...store.readToken(agent), expiry_date: Date.now() - 1000 });

// ── which client is used ──
test('no own client: the install client is used for the sign-in link, the code exchange and the refresh', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth, gmail } = env.service;
    assert.deepEqual(store.mailboxClientPublic('agent-a'), { own: false, clientId: '' });
    assert.equal(store.clientFor('agent-a').own, false);
    assert.equal(store.clientFor('agent-a').clientId, INST_ID);
    const s = await oauth.start({ agent: 'agent-a', local: false });
    assert.equal(new URL(s.url).searchParams.get('client_id'), INST_ID);
    assert.equal((await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)))).ok, true);
    assert.equal(exchanges(g)[0].form.client_id, INST_ID);
    assert.equal(exchanges(g)[0].form.client_secret, INST_SECRET);
    expireToken(store);
    await gmail.getAccessToken('agent-a');
    assert.equal(refreshes(g)[0].form.client_id, INST_ID);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
  });
});

test('an own client is used for that mailbox\'s sign-in link, code exchange and refresh; another mailbox keeps the install client', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth, gmail } = env.service;
    store.setMailboxClient('agent-a', OWN);
    assert.deepEqual(store.mailboxClientPublic('agent-a'), { own: true, clientId: OWN_ID.slice(-6) });
    const own = store.clientFor('agent-a');
    assert.deepEqual({ ...own }, { clientId: OWN_ID, clientSecret: OWN_SECRET, own: true });
    const s = await oauth.start({ agent: 'agent-a', local: false });
    assert.equal(new URL(s.url).searchParams.get('client_id'), OWN_ID);
    assert.equal((await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)))).ok, true);
    assert.equal(exchanges(g)[0].form.client_id, OWN_ID);
    assert.equal(exchanges(g)[0].form.client_secret, OWN_SECRET);
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes['agent-a'].tokenClientId, OWN_ID, 'the client the token was made with is kept');
    expireToken(store);
    await gmail.getAccessToken('agent-a');
    assert.equal(refreshes(g)[0].form.client_id, OWN_ID);
    assert.equal(refreshes(g)[0].form.client_secret, OWN_SECRET);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    // another mailbox is untouched
    const s2 = await oauth.start({ agent: 'agent-b', local: false });
    assert.equal(new URL(s2.url).searchParams.get('client_id'), INST_ID);
    assert.deepEqual(store.mailboxClientPublic('agent-b'), { own: false, clientId: '' });
  });
});

test('a mailbox that is not connected yet can be given an own client, and its sign-in needs no install client', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.clearClient();
    const admin = caller(env);
    assert.equal((await admin('POST', '/api/agent-mail/agent-b/signin', {})).status, 409, 'no client of any kind: refused');
    const set = await admin('POST', '/api/agent-mail/agent-b/client', OWN);
    assert.equal(set.status, 200);
    assert.deepEqual(set.body.client, { own: true, clientId: OWN_ID.slice(-6) });
    assert.equal(set.body.status, 'none');
    const start = await admin('POST', '/api/agent-mail/agent-b/signin', {});
    assert.equal(start.status, 200);
    assert.equal(new URL(start.body.url).searchParams.get('client_id'), OWN_ID);
    const list = (await admin('GET', '/api/agent-mail')).body;
    const row = list.mailboxes.find((m) => m.agent === 'agent-b');
    assert.ok(row, 'the not-yet-connected mailbox is in the list');
    assert.equal(row.status, 'none');
    assert.deepEqual(row.client, { own: true, clientId: OWN_ID.slice(-6) });
  });
});

// ── a change bumps the gen and needs a new sign-in ──
test('giving an own client and removing it each change the gen and need a new sign-in; the mailbox is connected again by signing in', async () => {
  await withEnv(async (env) => {
    const { store, gmail } = env.service;
    assert.equal((await signIn(env)).ok, true);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    let gen = store.genOf('agent-a');
    store.setMailboxClient('agent-a', OWN);
    assert.notEqual(store.genOf('agent-a'), gen, 'set: a new gen');
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin', 'the token was made with the install client');
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_signin');
    assert.equal((await signIn(env)).ok, true);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    gen = store.genOf('agent-a');
    assert.equal(store.clearMailboxClient('agent-a'), true);
    assert.notEqual(store.genOf('agent-a'), gen, 'clear: a new gen');
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin', 'the token was made with the own client');
    assert.deepEqual(store.mailboxClientPublic('agent-a'), { own: false, clientId: '' });
    assert.equal((await signIn(env)).ok, true);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    gen = store.genOf('agent-a');
    assert.equal(store.clearMailboxClient('agent-a'), false, 'nothing to clear');
    assert.equal(store.genOf('agent-a'), gen, 'and nothing changed');
  });
});

test('a waiting sign-in is dropped when the mailbox\'s client changes; completing it connects nothing and sends nothing to Google', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    const state = stateOf(s.url);
    store.setMailboxClient('agent-a', OWN);
    assert.equal(store.pendingFor(s.id), null);
    const r = await oauth.paste('agent-a', s.id, addr(env, state));
    assert.equal(r.ok, false);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(tokenCalls(g).length, 0);
    // the route ends the waiting sign-in first, so the page that polls hears why
    const s2 = await oauth.start({ agent: 'agent-a', local: false });
    assert.equal((await caller(env)('DELETE', '/api/agent-mail/agent-a/client')).status, 200);
    const st = oauth.status('agent-a', s2.id);
    assert.equal(st.state, 'failed');
    assert.match(st.error, /Google client was changed/);
  });
});

test('a sign-in that began with one client refuses to finish when the install client was replaced meanwhile (no gen change there)', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    store.setClient({ clientId: 'another-install-id-999999', clientSecret: 'another-secret' });
    const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'stale');
    assert.equal(tokenCalls(g).length, 0, 'nothing was exchanged');
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
  });
});

test('an own client given while Google is answering the code exchange: the sign-in commits nothing (stale)', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    g.state.onRequest = async (rec) => { if (rec.path === '/token') { g.state.onRequest = null; store.setMailboxClient('agent-a', OWN); } };
    const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'stale');
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(store.readToken('agent-a'), null);
  });
});

test('a refresh made with the old client commits nothing when an own client is given while Google answers', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    assert.equal((await signIn(env)).ok, true);
    expireToken(store);
    const oldToken = store.readToken('agent-a').access_token;
    g.state.onRequest = async (rec) => { if (rec.path === '/token' && rec.form.grant_type === 'refresh_token') { g.state.onRequest = null; store.setMailboxClient('agent-a', OWN); } };
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'changed');
    assert.equal(store.readToken('agent-a').access_token, oldToken, 'the new token was not written');
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin');
  });
});

test('a mailbox connected before tokenClientId existed counts as made with the install client', async () => {
  await withEnv(async (env) => {
    assert.equal((await signIn(env)).ok, true);
    const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    delete doc.mailboxes['agent-a'].tokenClientId;
    fs.writeFileSync(env.file, JSON.stringify(doc));
    const again = createAgentMail({ file: env.file, keyFile: env.keyFile, identityOf: (n) => 'box:' + n, zoneFor: () => 'UTC' });
    assert.equal(again.store.mailboxPublic('agent-a').status, 'connected');
    again.store.setMailboxClient('agent-a', OWN);
    assert.equal(again.store.mailboxPublic('agent-a').status, 'needs_signin');
  });
});

// ── the secret never shows ──
test('the own client\'s secret is in no answer, not in the file in the clear, and not in anything logged; it is sealed for its mailbox only', async () => {
  const logged = [];
  const saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { saved[k] = console[k]; console[k] = (...a) => { logged.push(a.map(String).join(' ')); }; }
  let answers = '';
  try {
    await withEnv(async (env, g) => {
      const admin = caller(env);
      const set = await admin('POST', '/api/agent-mail/agent-a/client', OWN);
      answers += JSON.stringify(set.body);
      const s = await admin('POST', '/api/agent-mail/agent-a/signin', {});
      answers += JSON.stringify(s.body);
      const paste = await admin('POST', `/api/agent-mail/agent-a/signin/${s.body.id}/paste`, { address: addr(env, stateOf(s.body.url)) });
      answers += JSON.stringify(paste.body);
      answers += JSON.stringify((await admin('GET', '/api/agent-mail')).body);
      answers += JSON.stringify((await admin('POST', '/api/agent-mail/agent-a/client', { clientId: OWN_ID, clientSecret: 'bad secret' })).body);
      answers += JSON.stringify((await admin('DELETE', '/api/agent-mail/agent-a/client')).body);
      // a refused refresh and a refused exchange (named errors) are said in plain words and carry no secret either
      await admin('POST', '/api/agent-mail/agent-a/client', OWN);
      g.state.exchangeError = 'access_denied';
      const s2 = await admin('POST', '/api/agent-mail/agent-a/signin', {});
      answers += JSON.stringify((await admin('POST', `/api/agent-mail/agent-a/signin/${s2.body.id}/paste`, { address: addr(env, stateOf(s2.body.url)) })).body);
      answers += JSON.stringify((await admin('GET', `/api/agent-mail/agent-a/signin/${s2.body.id}`)).body);
      assert.ok(!fs.readFileSync(env.file, 'utf8').includes(OWN_SECRET), 'sealed in the file');
      // sealed with the mailbox's own AAD: the same bytes copied to another mailbox cannot be opened, and never fall back to the install client
      const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
      doc.mailboxes['agent-b'] = { ...doc.mailboxes['agent-a'], client: { ...doc.mailboxes['agent-a'].client } };
      fs.writeFileSync(env.file, JSON.stringify(doc));
      const again = createAgentMail({ file: env.file, keyFile: env.keyFile, identityOf: (n) => 'box:' + n, zoneFor: () => 'UTC' });
      assert.deepEqual(again.store.mailboxClientPublic('agent-b').own, true);
      assert.equal(again.store.clientFor('agent-b'), null, 'unreadable: no secret, and no fall back to the install client');
      assert.equal(again.store.clientFor('agent-a').clientSecret, OWN_SECRET);
    });
  } finally { for (const k of Object.keys(saved)) console[k] = saved[k]; }
  for (const secret of [OWN_SECRET, INST_SECRET, 'good-code']) {
    assert.ok(!answers.includes(secret), 'an answer carries a secret');
    assert.ok(!logged.join('\n').includes(secret), 'the log carries a secret');
  }
  for (const secret of ['rt-1', 'at-1']) assert.ok(!logged.join('\n').includes(secret), 'the log carries a token');
  assert.ok(!/secretEnc|tokenEnc|verifier/.test(answers));
});

// ── the routes ──
test('the own-client routes refuse a session that is not an admin\'s own (403 on POST and DELETE); nothing is stored', async () => {
  await withEnv(async (env) => {
    const notAdmin = caller(env, { admin: false });
    for (const [m, b] of [['POST', OWN], ['DELETE', undefined]]) {
      const r = await notAdmin(m, '/api/agent-mail/agent-a/client', b);
      assert.equal(r.status, 403, m);
      assert.equal(r.body.ok, false);
      assert.ok(!JSON.stringify(r.body).includes(OWN_SECRET));
    }
    assert.equal(env.service.store.mailboxClientPublic('agent-a').own, false);
    assert.equal(env.service.store.genOf('agent-a'), 0, 'no gen change');
  });
});

test('the admin check is made again after the body is read: a session that ended meanwhile changes nothing', async () => {
  await withEnv(async (env) => {
    let calls = 0;
    const r = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/agent-a/client', req: {}, isAdminSession: () => ++calls === 1, readBody: async () => JSON.stringify(OWN), service: env.service, agents: () => AGENTS });
    assert.equal(r.status, 403);
    assert.equal(env.service.store.mailboxClientPublic('agent-a').own, false);
    assert.equal(env.service.store.genOf('agent-a'), 0);
  });
});

test('an agent deleted while the body was read: 404 and nothing stored', async () => {
  await withEnv(async (env) => {
    let calls = 0;
    const r = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/agent-a/client', req: {}, isAdminSession: () => true, readBody: async () => JSON.stringify(OWN), service: env.service, agents: () => (++calls === 1 ? AGENTS : []) });
    assert.equal(r.status, 404);
    assert.equal(env.service.store.mailboxClientPublic('agent-a').own, false);
  });
});

test('own-client routes: unknown agent 404, wrong method 405, bad shapes 400 with nothing stored, an agent named outbox keeps this page', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    assert.equal((await admin('POST', '/api/agent-mail/nobody/client', OWN)).status, 404);
    assert.equal((await admin('DELETE', '/api/agent-mail/nobody/client')).status, 404);
    assert.equal((await admin('GET', '/api/agent-mail/agent-a/client')).status, 405);
    assert.equal((await admin('POST', '/api/agent-mail/agent-a/client', JSON.stringify({ clientId: OWN_ID }))).status, 400);
    assert.equal((await admin('POST', '/api/agent-mail/agent-a/client', { clientId: 'has space', clientSecret: OWN_SECRET })).status, 400);
    assert.equal((await admin('POST', '/api/agent-mail/agent-a/client', { clientId: OWN_ID, clientSecret: 'a b' })).status, 400);
    assert.equal((await admin('POST', '/api/agent-mail/agent-a/client', 'not json')).status, 400);
    const web = await admin('POST', '/api/agent-mail/agent-a/client', { json: JSON.stringify({ web: { client_id: OWN_ID, client_secret: OWN_SECRET } }) });
    assert.equal(web.status, 400);
    assert.match(web.body.error, /Desktop app/);
    assert.ok(!JSON.stringify(web.body).includes(OWN_SECRET));
    assert.equal(env.service.store.mailboxClientPublic('agent-a').own, false, 'nothing was stored');
    const named = caller(env, { agents: [{ name: 'outbox', display: 'Outbox' }] });
    const r = await named('POST', '/api/agent-mail/outbox/client', OWN);
    assert.equal(r.status, 200);
    assert.equal(env.service.store.mailboxClientPublic('outbox').own, true);
  });
});

test('own-client routes: the downloaded client JSON file (installed shape, as text or as an object) sets it; DELETE puts the install client back', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    const file = { installed: { client_id: OWN_ID, client_secret: OWN_SECRET, project_id: 'p', auth_uri: 'https://accounts.example.test/auth' } };
    let r = await admin('POST', '/api/agent-mail/agent-a/client', { json: JSON.stringify(file) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.client, { own: true, clientId: OWN_ID.slice(-6) });
    assert.equal(env.service.store.clientFor('agent-a').clientSecret, OWN_SECRET);
    assert.ok(!JSON.stringify(r.body).includes(OWN_SECRET));
    r = await admin('POST', '/api/agent-mail/agent-b/client', { json: file });
    assert.equal(r.status, 200);
    assert.equal(env.service.store.clientFor('agent-b').clientId, OWN_ID);
    r = await admin('DELETE', '/api/agent-mail/agent-a/client');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.client, { own: false, clientId: '' });
    assert.equal(env.service.store.clientFor('agent-a').clientId, INST_ID);
    assert.equal(env.service.store.mailboxClientPublic('agent-b').own, true, 'the other mailbox keeps its own');
  });
});

test('the list gives every mailbox row client: { own, clientId (last six) }', async () => {
  await withEnv(async (env) => {
    const admin = caller(env);
    assert.equal((await signIn(env, 'agent-a')).ok, true);
    assert.equal((await signIn(env, 'agent-b')).ok, true);
    await admin('POST', '/api/agent-mail/agent-b/client', OWN);
    const rows = (await admin('GET', '/api/agent-mail')).body.mailboxes;
    const a = rows.find((m) => m.agent === 'agent-a'); const b = rows.find((m) => m.agent === 'agent-b');
    assert.deepEqual(a.client, { own: false, clientId: '' });
    assert.deepEqual(b.client, { own: true, clientId: OWN_ID.slice(-6) });
    assert.equal(a.status, 'connected');
    assert.equal(b.status, 'needs_signin', 'its token was made with the install client');
  });
});

// ── removing things ──
test('removing the install client keeps a mailbox\'s own client; disconnect keeps it; forgetAgent removes it', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setMailboxClient('agent-a', OWN);
    assert.equal((await signIn(env)).ok, true);
    store.clearClient();
    assert.equal(store.mailboxClientPublic('agent-a').own, true, 'the install client went; the own client stayed');
    assert.equal(store.clientFor('agent-a').clientId, OWN_ID);
    assert.equal(store.clientFor('agent-b'), null, 'a mailbox with no own client has none now');
    assert.equal(store.mailboxPublic('agent-a').status, 'connected', 'its token was made with its own client');
    store.disconnect('agent-a');
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(store.mailboxClientPublic('agent-a').own, true, 'disconnect keeps the own client');
    assert.equal(env.service.forgetAgent('agent-a'), true);
    assert.equal(store.mailboxClientPublic('agent-a').own, false, 'forgetAgent removes it');
    assert.equal(store.clientFor('agent-a'), null);
    assert.ok(!('agent-a' in JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes));
    assert.ok(!fs.readFileSync(env.file, 'utf8').includes(OWN_ID), 'not even its id is left');
  });
});

// ── the plain words when Google refuses the Gmail permission ──
test('sign-in: Google\'s named permission errors are said in plain words with the way out; the status the page polls says the same; nothing is connected', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    for (const code of ['access_denied', 'invalid_scope', 'admin_policy_enforced', 'org_internal']) {
      g.state.exchangeError = code;
      const s = await oauth.start({ agent: 'agent-a', local: false });
      const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
      assert.equal(r.ok, false, code);
      assert.equal(r.reason, 'permission', code);
      assert.ok(r.message.startsWith(PREFIX), `${code}: ${r.message}`);
      assert.ok(r.message.endsWith("If you made the client in Personal mode, try the classic steps under 'Other ways' in Settings > Mail for agents."), code);
      assert.equal(oauth.status('agent-a', s.id).error, r.message, 'the poll says the same');
      assert.ok(!r.message.includes(code), 'the raw error name is not the message');
      assert.equal(store.mailboxPublic('agent-a').status, 'none');
    }
    // an error that is not about the permission keeps the general words
    g.state.exchangeError = 'invalid_grant';
    const s = await oauth.start({ agent: 'agent-a', local: false });
    const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.reason, 'exchange');
    assert.ok(!r.message.startsWith(PREFIX));
  });
});

test('sign-in: client_user_mismatch says the client belongs to a different Google account', async () => {
  await withEnv(async (env, g) => {
    g.state.exchangeError = 'client_user_mismatch';
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.reason, 'permission');
    assert.equal(r.message, MISMATCH);
    assert.equal(env.service.oauth.status('agent-a', s.id).error, MISMATCH);
  });
});

test('sign-in: a granted scope list without gmail.modify says the Gmail permission was not given', async () => {
  await withEnv(async (env, g) => {
    g.state.grantedScope = 'https://www.googleapis.com/auth/gmail.readonly openid';
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.reason, 'scope');
    assert.ok(r.message.startsWith(PREFIX), r.message);
    assert.match(r.message, /Other ways/);
    assert.equal(env.service.store.hasMailbox('agent-a'), false);
  });
});

test('refresh: a named permission error marks needs_signin and says it in plain words (needs_permission); an ordinary refusal stays needs_signin', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    for (const code of ['admin_policy_enforced', 'client_user_mismatch']) {
      g.state.refreshError = null;
      assert.equal((await signIn(env)).ok, true);
      expireToken(store);
      g.state.refreshError = code;
      await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_permission' && (code === 'client_user_mismatch' ? e.message === MISMATCH : e.message.startsWith(PREFIX)));
      assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin', code);
    }
    g.state.refreshError = null;
    assert.equal((await signIn(env)).ok, true);
    expireToken(store);
    g.state.refreshRefused = true;
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_signin');
  });
});

test('refresh: an answer whose granted scope has no gmail.modify is a permission refusal', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    assert.equal((await signIn(env)).ok, true);
    expireToken(store);
    g.state.grantedScope = 'https://www.googleapis.com/auth/gmail.readonly';
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_permission' && e.message.startsWith(PREFIX));
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin');
  });
});

test('Gmail 403 insufficientPermissions / ACCESS_TOKEN_SCOPE_INSUFFICIENT is the permission message (needs_permission, mailbox needs sign-in); another 403 is an ordinary Gmail error', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    for (const kind of ['errors', 'details']) {
      assert.equal((await signIn(env)).ok, true);
      g.state.gmailForbidden = kind;
      await assert.rejects(() => gmail.search('agent-a', 'x'), (e) => e.code === 'needs_permission' && e.status === 403 && e.message.startsWith(PREFIX) && /Other ways/.test(e.message), kind);
      assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin', kind);
      g.state.gmailForbidden = null;
    }
    assert.equal((await signIn(env)).ok, true);
    g.state.gmailForbidden = 'other';
    await assert.rejects(() => gmail.search('agent-a', 'x'), (e) => e.code === 'gmail' && e.status === 403);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected', 'an ordinary 403 does not mark the mailbox');
  });
});

// ── piece 4 part A review fixes ──
const hold = (store, agent) => store.outboxAdd({ agent, identity: 'box:' + agent, gen: store.genOf(agent), to: ['mailbox-a@example.com'], cc: [], subject: 'Hello', text: 'Body', forUser: 'owner', forName: 'Owner' });
const holdersOf = (store) => store.outboxList().map((e) => e.agent).sort();

test('removing the install client: a mailbox with its own client keeps its gen, waiting sign-in and queued send; a default-dependent one loses all three', async () => {
  await withEnv(async (env) => {
    const { store, oauth } = env.service;
    store.setMailboxClient('agent-b', OWN);
    assert.equal((await signIn(env, 'agent-a')).ok, true);
    assert.equal((await signIn(env, 'agent-b')).ok, true);
    const sa = await oauth.start({ agent: 'agent-a', local: false });
    const sb = await oauth.start({ agent: 'agent-b', local: false });
    assert.ok(hold(store, 'agent-a').id);
    assert.ok(hold(store, 'agent-b').id);
    const genA = store.genOf('agent-a'); const genB = store.genOf('agent-b');
    store.clearClient();
    assert.equal(store.genOf('agent-b'), genB, 'own client: same gen');
    assert.notEqual(store.genOf('agent-a'), genA, 'default-dependent: new gen');
    assert.notEqual(store.pendingFor(sb.id), null, 'own client: the waiting sign-in stays');
    assert.equal(store.pendingFor(sa.id), null, 'default-dependent: the waiting sign-in is dropped');
    assert.deepEqual(holdersOf(store), ['agent-b'], 'only the own-client mailbox keeps its queued send');
    assert.equal(store.mailboxPublic('agent-b').status, 'connected');
  });
});

test('no client at all (own client cleared, no install client): the held token is needs_signin and getAccessToken throws needs_signin without asking Google', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    store.clearClient();
    store.setMailboxClient('agent-a', OWN);
    assert.equal((await signIn(env)).ok, true);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    assert.ok(store.readToken('agent-a').expiry_date > Date.now() + 60000, 'the access token is still fresh (cached)');
    assert.equal(store.clearMailboxClient('agent-a'), true);
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin');
    const before = g.state.requests.length;
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_signin');
    assert.equal(g.state.requests.length, before, 'no request reached Google');
  });
});

test('a token without tokenClientId is bound to the old install client when it is replaced or removed: needs_signin afterwards', async () => {
  const strip = (env) => {
    const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    delete doc.mailboxes['agent-a'].tokenClientId;
    fs.writeFileSync(env.file, JSON.stringify(doc));
    return createAgentMail({ file: env.file, keyFile: env.keyFile, identityOf: (n) => 'box:' + n, zoneFor: () => 'UTC' });
  };
  await withEnv(async (env) => {
    assert.equal((await signIn(env)).ok, true);
    const again = strip(env);
    assert.equal(again.store.mailboxPublic('agent-a').status, 'connected', 'the current install client made it');
    again.store.setClient({ clientId: 'replacement-install-id-777', clientSecret: 'replacement-secret' });
    assert.equal(again.store.mailboxPublic('agent-a').status, 'needs_signin', 'replaced: not made with the new client');
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes['agent-a'].tokenClientId, INST_ID, 'bound to the old client in the same write');
  });
  await withEnv(async (env) => {
    assert.equal((await signIn(env)).ok, true);
    const again = strip(env);
    again.store.clearClient();
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes['agent-a'].tokenClientId, INST_ID, 'removed: bound to the old client');
    again.store.setClient({ clientId: 'replacement-install-id-777', clientSecret: 'replacement-secret' });
    assert.equal(again.store.mailboxPublic('agent-a').status, 'needs_signin', 'a different client set after the removal');
  });
});

test('a refresh in flight when the install client is replaced commits nothing and the operation ends changed', async () => {
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    assert.equal((await signIn(env)).ok, true);
    expireToken(store);
    const oldToken = store.readToken('agent-a').access_token;
    g.state.onRequest = async (rec) => { if (rec.path === '/token' && rec.form.grant_type === 'refresh_token') { g.state.onRequest = null; store.setClient({ clientId: 'replacement-install-id-777', clientSecret: 'replacement-secret' }); } };
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'changed');
    assert.equal(store.readToken('agent-a').access_token, oldToken, 'the refreshed token was not written');
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin');
  });
  await withEnv(async (env, g) => {
    const { store, gmail } = env.service;
    assert.equal((await signIn(env)).ok, true);
    expireToken(store);
    const oldToken = store.readToken('agent-a').access_token;
    g.state.onRequest = async (rec) => { if (rec.path === '/token' && rec.form.grant_type === 'refresh_token') { g.state.onRequest = null; store.clearClient(); } };
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'changed');
    assert.equal(store.readToken('agent-a').access_token, oldToken, 'removed client: the refreshed token was not written');
  });
});

test('own-client set: an agent replaced under the same name while the body is read gives 404 and stores nothing; an agent that cannot be looked up gives 409', async () => {
  await withEnv(async (env) => {
    let version = 1;
    const service = createAgentMail({ file: env.file, keyFile: env.keyFile, identityOf: (n) => `box:${n}:${version}`, zoneFor: () => 'UTC' });
    const r = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/agent-a/client', req: {}, isAdminSession: () => true, readBody: async () => { version = 2; return JSON.stringify(OWN); }, service, agents: () => AGENTS });
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'No such agent.');
    assert.equal(service.store.mailboxClientPublic('agent-a').own, false, 'no client stored');
    assert.equal(service.store.genOf('agent-a'), 0);
    // not found at all before the body: 409, and the body is not even read
    const gone = createAgentMail({ file: env.file, keyFile: env.keyFile, identityOf: () => null, zoneFor: () => 'UTC' });
    let read = false;
    const r2 = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/agent-a/client', req: {}, isAdminSession: () => true, readBody: async () => { read = true; return JSON.stringify(OWN); }, service: gone, agents: () => AGENTS });
    assert.equal(r2.status, 409);
    assert.equal(r2.body.error, 'This agent could not be looked up just now.');
    assert.equal(read, false);
    assert.equal(gone.store.mailboxClientPublic('agent-a').own, false);
    const r3 = await routes.handle({ method: 'DELETE', pathname: '/api/agent-mail/agent-a/client', req: {}, isAdminSession: () => true, readBody: async () => '', service: gone, agents: () => AGENTS });
    assert.equal(r3.status, 409);
  });
});

test('own-client delete when the mailbox has no own client: { ok: true, changed: false } and its waiting sign-in is left alone', async () => {
  await withEnv(async (env) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    const gen = store.genOf('agent-a');
    const r = await caller(env)('DELETE', '/api/agent-mail/agent-a/client');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.changed, false);
    assert.notEqual(store.pendingFor(s.id), null, 'the sign-in still waits');
    assert.notEqual(oauth.status('agent-a', s.id).state, 'failed', 'and the page that polls is not told it was cancelled');
    assert.equal(store.genOf('agent-a'), gen);
  });
});
