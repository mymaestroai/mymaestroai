'use strict';
// Agent mailbox store: the client secret, the token and the PKCE verifier are encrypted on disk (file mode 0600) and never come back
// from a getter that a route uses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { startFakeGoogle } = require('./fixtures/fake-google');
const { makeEnv } = require('./helpers/agent-mail-env');

const SECRET = 'super-secret-client-value-9';
const TOKEN = { access_token: 'access-token-secret-1', refresh_token: 'refresh-token-secret-1', expiry_date: Date.now() + 3600000 };

async function withEnv(fn) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g);
  try { await fn(env); } finally { env.cleanup(); await g.close(); }
}

test('secrets are encrypted on disk and the file is mode 0600', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN, scope: 'gmail.modify' });
    store.putPending('abcdef0123456789', { agent: 'agent-a', state: 's1', verifier: 'verifier-secret-value', expiresAt: Date.now() + 1000 });
    const raw = fs.readFileSync(env.file, 'utf8');
    for (const secret of [SECRET, TOKEN.access_token, TOKEN.refresh_token, 'verifier-secret-value']) assert.ok(!raw.includes(secret), `${secret} must not be on disk in clear`);
    const doc = JSON.parse(raw);
    assert.ok(doc.client.secretEnc.ct && doc.client.secretEnc.iv && doc.client.secretEnc.tag, 'AES-GCM record');
    assert.ok(doc.mailboxes['agent-a'].tokenEnc.ct);
    assert.equal(fs.statSync(env.file).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(env.dir).filter((f) => f.endsWith('.tmp')).length, 0, 'atomic write leaves no temp file');
    assert.deepEqual(store.clientSecretValue(), { clientId: 'client-id-123456', clientSecret: SECRET });
    assert.equal(store.readToken('agent-a').refresh_token, TOKEN.refresh_token);
    assert.equal(store.pendingFor('abcdef0123456789').verifier, 'verifier-secret-value');
  });
});

test('a fresh store reads the same file back (decrypts with the same key)', async () => {
  await withEnv(async (env) => {
    env.service.store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    const { createStore } = require('../lib/agent-mail/store');
    const again = createStore({ file: env.file, keyFile: env.keyFile });
    assert.equal(again.clientSecretValue().clientSecret, SECRET);
  });
});

test('the getters routes use never carry a secret, a token or a verifier', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN, scope: 'gmail.modify' });
    const shown = JSON.stringify([store.clientPublic(), store.mailboxPublic('agent-a'), store.mailboxesPublic(), store.mailboxPublic('agent-b')]);
    for (const secret of [SECRET, TOKEN.access_token, TOKEN.refresh_token]) assert.ok(!shown.includes(secret));
    assert.ok(!/secretEnc|tokenEnc|verifier/.test(shown));
    assert.equal(store.clientPublic().clientId, '123456', 'the client id is masked to its last 6');
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    assert.equal(store.mailboxPublic('agent-a').mode, 'draft', 'Draft only is the default');
    assert.equal(store.mailboxPublic('agent-b').status, 'none');
  });
});

test('a ciphertext cannot be moved to another agent (AAD binds the agent)', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    doc.mailboxes['agent-b'] = { ...doc.mailboxes['agent-a'], address: 'mailbox-b@example.com' };
    fs.writeFileSync(env.file, JSON.stringify(doc));
    const { createStore } = require('../lib/agent-mail/store');
    const s2 = createStore({ file: env.file, keyFile: env.keyFile });
    assert.equal(s2.readToken('agent-b'), null);
    assert.equal(s2.readToken('agent-a').refresh_token, TOKEN.refresh_token);
  });
});

test('disconnect removes the token and keeps the settings; clearClient removes the client', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    store.disconnect('agent-a');
    assert.equal(store.readToken('agent-a'), null);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(store.mailboxPublic('agent-a').mode, 'draft');
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes['agent-a'].tokenEnc, null, 'no token on disk after disconnect');
    store.clearClient();
    assert.equal(store.clientPublic().set, false);
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).client, null);
  });
});

test('arcSenders: default empty, setArc refuses an address that is not approved, setApproved prunes it', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, []);
    assert.deepEqual(store.mailboxPublic('agent-b').arcSenders, []);
    assert.equal(store.setArc('agent-a', 'sender@example.org', true), false, 'not approved: refused');
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, []);
    store.setApproved('agent-a', ['Sender@Example.org', 'other@example.org']);
    assert.equal(store.setArc('agent-a', 'SENDER@example.org', true), true);
    assert.equal(store.setArc('agent-a', 'stranger@example.org', true), false);
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, ['sender@example.org'], 'stored lower-case');
    assert.deepEqual(store.mailboxesPublic().find((x) => x.agent === 'agent-a').arcSenders, ['sender@example.org']);
    assert.deepEqual(store.watchable()[0].arcSenders, ['sender@example.org']);
    store.setApproved('agent-a', ['other@example.org']);   // sender@ is no longer approved
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, [], 'pruned');
    assert.equal(store.setArc('agent-a', 'other@example.org', true), true);
    assert.equal(store.setArc('agent-a', 'other@example.org', false), true);
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, []);
    store.setApproved('agent-a', ['sender@example.org', 'other@example.org']);
    assert.deepEqual(store.mailboxPublic('agent-a').arcSenders, [], 'a re-approved address starts with ARC off');
  });
});

test('the store reuses the connector encryption (the same key and scheme open its records)', async () => {
  await withEnv(async (env) => {
    const connectors = require('../lib/connectors');
    env.service.store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    const rec = JSON.parse(fs.readFileSync(env.file, 'utf8')).client.secretEnc;
    const key = connectors.loadHubKey(env.keyFile);
    assert.equal(connectors.decrypt(key, rec, 'agent-mail:client'), SECRET);
    assert.throws(() => connectors.decrypt(key, rec, 'agent-mail:token:agent-a'));
    assert.equal(fs.statSync(env.keyFile).mode & 0o777, 0o600);
  });
});
