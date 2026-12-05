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
    const s2 = createStore({ file: env.file, keyFile: env.keyFile, identityOf: (n) => 'box:' + n });   // strict: a store needs to tell the agents to open a token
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

test('forgetAgent (an agent was deleted) removes the mailbox, its token, settings, watch state and waiting sign-ins; a later agent of the name starts with nothing', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    store.connect('agent-b', { address: 'mailbox-b@example.com', token: TOKEN });
    store.setApproved('agent-a', ['sender@example.org']);
    store.setCc('agent-a', ['copy@example.org']);
    store.setWatch('agent-a', { since: 1, seen: { m1: 5 }, wakes: [] });
    store.putPending('abcdef0123456789', { agent: 'agent-a', state: 's1', verifier: 'v1', expiresAt: Date.now() + 60000 });
    store.putPending('fedcba9876543210', { agent: 'agent-b', state: 's2', verifier: 'v2', expiresAt: Date.now() + 60000 });
    assert.equal(store.hasMailbox('agent-a'), true);
    assert.equal(store.forgetAgent('agent-a'), true);
    const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    assert.deepEqual(Object.keys(doc.mailboxes), ['agent-b'], 'the record, with its token, is gone from the file');
    assert.deepEqual(Object.keys(doc.pending), ['fedcba9876543210'], 'its waiting sign-in is gone; another agent\'s stays');
    assert.equal(store.hasMailbox('agent-a'), false);
    assert.equal(store.readToken('agent-a'), null);
    assert.equal(store.addressOf('agent-a'), null);
    assert.equal(store.watchOf('agent-a'), null);
    assert.equal(store.pendingFor('abcdef0123456789'), null);
    assert.deepEqual(store.watchable().map((b) => b.agent), []);
    assert.deepEqual([store.mailboxPublic('agent-a').status, store.mailboxPublic('agent-a').approved, store.mailboxPublic('agent-a').cc], ['none', [], []]);
    assert.equal(store.hasMailbox('agent-b'), true, 'another agent\'s mailbox is untouched');
    assert.equal(store.forgetAgent('agent-a'), false, 'nothing left to forget');
    // the agent is made again under the same name: it has no mailbox until it signs in itself
    assert.equal(store.hasMailbox('agent-a'), false);
    store.connect('agent-a', { address: 'mailbox-new@example.com', token: { ...TOKEN, access_token: 'second-token' } });
    assert.equal(store.readToken('agent-a').access_token, 'second-token');
    assert.deepEqual(store.mailboxPublic('agent-a').approved, [], 'the settings of the earlier agent did not come back');
  });
});

test('a mailbox is not given to a different agent that carries the same name (identity), and a sign-in started for the earlier one cannot connect it', async () => {
  const ids = { 'agent-a': 'box:one' };
  const g = await startFakeGoogle();
  const env = await makeEnv(g, { identityOf: (a) => ids[a] || null });
  try {
    const { store, gmail } = env.service;
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    store.setApproved('agent-a', ['sender@example.org']);
    assert.equal(store.hasMailbox('agent-a'), true);
    assert.equal(store.watchable().length, 1);
    ids['agent-a'] = 'box:two';   // deleted and made again under the same name, without the deletion hook having run
    assert.equal(store.hasMailbox('agent-a'), false);
    assert.equal(store.statusOf('agent-a'), 'none');
    assert.equal(store.readToken('agent-a'), null);
    assert.equal(store.addressOf('agent-a'), null);
    assert.deepEqual([store.mailboxPublic('agent-a').status, store.mailboxPublic('agent-a').address], ['none', null]);
    assert.deepEqual(store.watchable(), []);
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'no_mailbox');
    ids['agent-a'] = null;   // the agent cannot be told (list unreadable): strict, so the mailbox is not usable just now ...
    assert.equal(store.hasMailbox('agent-a'), false);
    assert.equal(store.readToken('agent-a'), null);
    assert.deepEqual(store.watchable(), []);
    assert.equal(store.lookupFailed('agent-a'), true, '... and the reason is "could not be looked up", which is retryable');
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'unavailable' && /could not be looked up just now\. Try again in a moment\./.test(e.message));
    ids['agent-a'] = 'box:one';   // the list reads again: the mailbox is back, nothing was lost
    assert.equal(store.lookupFailed('agent-a'), false);
    assert.equal(store.hasMailbox('agent-a'), true);
    // a sign-in started for box:one, finished after the name changed hands
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    ids['agent-b'] = 'box:b1';
    const s = await env.service.oauth.start({ agent: 'agent-b', local: false });
    ids['agent-b'] = 'box:b2';   // agent-b was deleted and another agent got its name while the sign-in page was open
    const r = await env.service.oauth.paste('agent-b', s.id, `http://localhost:${env.port}/callback?state=${new URL(s.url).searchParams.get('state')}&code=good-code`);
    assert.equal(r.ok, false);
    assert.equal(store.mailboxPublic('agent-b').status, 'none');
  } finally { env.cleanup(); await g.close(); }
});

test('gen: a new number on every connect, disconnect and client removal; a waiting sign-in remembers the gen it started with; stale work commits nothing', async () => {
  await withEnv(async (env) => {
    const { store } = env.service;
    store.setClient({ clientId: 'client-id-123456', clientSecret: SECRET });
    assert.equal(store.genOf('agent-a'), 0);
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    const g1 = store.genOf('agent-a');
    assert.ok(g1 > 0);
    store.putPending('abcdef0123456789', { agent: 'agent-a', state: 's1', verifier: 'v1', expiresAt: Date.now() + 60000 });
    assert.equal(store.pendingFor('abcdef0123456789').gen, g1);
    // stale work: nothing is written, nothing is marked
    store.disconnect('agent-a');
    const g2 = store.genOf('agent-a');
    assert.ok(g2 > g1);
    assert.equal(store.pendingFor('abcdef0123456789'), null, 'Disconnect drops the sign-in that was waiting');
    assert.equal(store.connect('agent-a', { address: 'late@example.com', token: TOKEN, ifGen: g1 }), false);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    const g3 = store.genOf('agent-a');
    assert.ok(g3 > g2);
    assert.equal(store.writeToken('agent-a', { ...TOKEN, access_token: 'stale-write' }, g2), false);
    assert.equal(store.readToken('agent-a').access_token, TOKEN.access_token);
    assert.equal(store.markNeedsSignin('agent-a', g2), false);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
    assert.equal(store.writeToken('agent-a', { ...TOKEN, access_token: 'fresh-write' }, g3), true);
    assert.equal(store.genOf('agent-a'), g3, 'a refreshed token does not change the gen');
    assert.equal(store.setWatch('agent-a', { since: 1, seen: {}, wakes: [] }, g2), false, 'a watch state of the earlier connection is not saved');
    assert.equal(store.watchOf('agent-a'), null);
    store.clearClient();
    assert.ok(store.genOf('agent-a') > g3, 'removing the client gives every mailbox a new gen');
    // a gen is never reused, even for a mailbox forgotten and connected again
    const g4 = store.genOf('agent-a');
    store.forgetAgent('agent-a');
    store.connect('agent-a', { address: 'mailbox-a@example.com', token: TOKEN });
    assert.ok(store.genOf('agent-a') > g4);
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
