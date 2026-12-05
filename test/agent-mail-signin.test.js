'use strict';
// The mailbox sign-in against the stand-in Google (127.0.0.1 only): the link, PKCE and state, the pasted address and its refusals,
// single use, the encrypted token and the address read from the profile, the loopback listener (127.0.0.1, only while a sign-in
// is pending, only for this computer, closed when it ends), and the refresh with needs_signin on a refusal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { startFakeGoogle } = require('./fixtures/fake-google');
const { makeEnv } = require('./helpers/agent-mail-env');

const SECRET = 'client-secret-value-zz';
const ID = 'client-id-123456.apps.example.test';

async function withEnv(fn, opts) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g, opts);
  env.service.store.setClient({ clientId: ID, clientSecret: SECRET });
  try { await fn(env, g); } finally { env.cleanup(); await g.close(); }
}
const stateOf = (url) => new URL(url).searchParams.get('state');
const addr = (env, state, extra = 'code=good-code') => `http://localhost:${env.port}/callback?state=${state}&${extra}`;
const tokenCalls = (g) => g.state.requests.filter((r) => r.path === '/token');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    req.on('error', reject);
  });
}
const portOpen = (port) => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });

test('start: the link is on the sign-in host with PKCE S256, offline access, one scope, and a state', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const u = new URL(s.url);
    assert.equal(u.origin + u.pathname, g.authUrl);
    const q = u.searchParams;
    assert.equal(q.get('client_id'), ID);
    assert.equal(q.get('redirect_uri'), `http://localhost:${env.port}/callback`);
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/gmail.modify');
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('prompt'), 'consent');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('state'), /^[a-f0-9]{32}$/);
    const verifier = env.service.store.pendingFor(s.id).verifier;
    assert.equal(q.get('code_challenge'), crypto.createHash('sha256').update(verifier).digest('base64url'));
    assert.ok(!s.url.includes(SECRET), 'the client secret is never in the link');
    assert.equal(s.finishesByItself, false);
    assert.deepEqual(env.service.oauth.status('agent-a', s.id), { state: 'waiting' });
    assert.equal(env.service.oauth.status('agent-b', s.id), null, 'another agent cannot read this sign-in');
  });
});

test('start: the default link is on accounts.google.com /o/oauth2/v2/auth', async () => {
  await withEnv(async (env) => {
    const { createOAuth } = require('../lib/agent-mail/oauth');
    const saved = process.env.AGENT_MAIL_GOOGLE_AUTH; delete process.env.AGENT_MAIL_GOOGLE_AUTH;
    try {
      const o = createOAuth({ store: env.service.store, callbackPort: env.port });
      const s = await o.start({ agent: 'agent-a', local: false });
      const u = new URL(s.url);
      assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
      o.cancelAll();
    } finally { if (saved !== undefined) process.env.AGENT_MAIL_GOOGLE_AUTH = saved; }
  });
});

test('start without a client is refused', async () => {
  await withEnv(async (env) => {
    env.service.store.clearClient();
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    assert.ok(s.error && !s.url);
  });
});

test('paste-back: wrong state, wrong host, wrong port or path, no code, empty -> refused, sign-in keeps waiting, nothing exchanged', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const state = stateOf(s.url);
    const bad = [
      [addr(env, 'f'.repeat(32)), 'state'],
      [`http://localhost:${env.port}/callback?code=good-code`, 'state'],
      [`http://evil.example:${env.port}/callback?state=${state}&code=good-code`, 'host'],
      [`https://localhost:${env.port}/callback?state=${state}&code=good-code`, 'scheme'],
      [`http://localhost:${env.port + 1}/callback?state=${state}&code=good-code`, 'port'],
      [`http://localhost:${env.port}/other?state=${state}&code=good-code`, 'path'],
      [`http://localhost:${env.port}/callback?state=${state}`, 'nocode'],
      [`http://user:pw@localhost:${env.port}/callback?state=${state}&code=good-code`, 'host'],
      ['not an address', 'format'],
      ['', 'empty'],
    ];
    for (const [text, reason] of bad) {
      const r = await env.service.oauth.paste('agent-a', s.id, text);
      assert.equal(r.ok, false, text);
      assert.equal(r.reason, reason, text);
      assert.ok(!String(r.message).includes('good-code'), 'a refusal never repeats the pasted code');
    }
    assert.equal(tokenCalls(g).length, 0, 'no refused paste reaches Google');
    assert.equal(env.service.store.hasMailbox('agent-a'), false);
    assert.deepEqual(env.service.oauth.status('agent-a', s.id), { state: 'waiting' });
    assert.equal((await env.service.oauth.paste('agent-b', s.id, addr(env, state))).ok, false, 'another agent cannot finish it');
    assert.equal(tokenCalls(g).length, 0);
  });
});

test('paste-back: an address with error= ends the sign-in as refused', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const r = await env.service.oauth.paste('agent-a', s.id, `http://localhost:${env.port}/callback?state=${stateOf(s.url)}&error=access_denied`);
    assert.equal(r.reason, 'refused');
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'failed');
    assert.equal(tokenCalls(g).length, 0);
    assert.equal((await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)))).ok, false, 'a refused sign-in cannot be finished later');
  });
});

test('paste-back: the good address stores the token encrypted and reads the address from the profile', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const verifier = env.service.store.pendingFor(s.id).verifier;
    const r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.deepEqual(r, { ok: true, address: 'mailbox-a@example.com' });
    assert.deepEqual(env.service.oauth.status('agent-a', s.id), { state: 'done', address: 'mailbox-a@example.com' });
    const ex = tokenCalls(g);
    assert.equal(ex.length, 1);
    assert.equal(ex[0].form.grant_type, 'authorization_code');
    assert.equal(ex[0].form.code, 'good-code');
    assert.equal(ex[0].form.code_verifier, verifier);
    assert.equal(ex[0].form.client_id, ID);
    assert.equal(ex[0].form.client_secret, SECRET);
    assert.equal(ex[0].form.redirect_uri, `http://localhost:${env.port}/callback`);
    const prof = g.state.requests.find((x) => x.path === '/gmail/v1/users/me/profile');
    assert.equal(prof.auth, 'Bearer at-1');
    const pub = env.service.store.mailboxPublic('agent-a');
    assert.equal(pub.status, 'connected');
    assert.equal(pub.address, 'mailbox-a@example.com');
    assert.equal(pub.mode, 'draft');
    const raw = fs.readFileSync(env.file, 'utf8');
    for (const secret of [SECRET, 'at-1', 'rt-1', verifier]) assert.ok(!raw.includes(secret), 'nothing secret is on disk in clear');
    assert.equal(fs.statSync(env.file).mode & 0o777, 0o600);
    assert.equal(env.service.store.readToken('agent-a').refresh_token, 'rt-1');
    assert.equal(env.service.store.pendingFor(s.id), null, 'the pending sign-in is gone');
  });
});

test('paste-back: a used address is refused (single use), also when two arrive together', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const a = addr(env, stateOf(s.url));
    const [r1, r2] = await Promise.all([env.service.oauth.paste('agent-a', s.id, a), env.service.oauth.paste('agent-a', s.id, a)]);
    assert.equal([r1, r2].filter((r) => r.ok).length, 1, 'exactly one finishes');
    assert.equal(tokenCalls(g).length, 1, 'one exchange only');
    const again = await env.service.oauth.paste('agent-a', s.id, a);
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'used');
    assert.equal(tokenCalls(g).length, 1);
  });
});

test('a newer sign-in replaces the older one (the old state no longer works)', async () => {
  await withEnv(async (env, g) => {
    const s1 = await env.service.oauth.start({ agent: 'agent-a', local: false });
    const s2 = await env.service.oauth.start({ agent: 'agent-a', local: false });
    assert.equal((await env.service.oauth.paste('agent-a', s1.id, addr(env, stateOf(s1.url)))).ok, false);
    assert.equal((await env.service.oauth.paste('agent-a', s2.id, addr(env, stateOf(s1.url)))).reason, 'state', 'the old state is not accepted on the new sign-in');
    assert.equal(tokenCalls(g).length, 0);
    assert.equal((await env.service.oauth.paste('agent-a', s2.id, addr(env, stateOf(s2.url)))).ok, true);
  });
});

test('exchange failures: a bad code, no refresh token, too little scope -> failed, nothing connected', async () => {
  await withEnv(async (env, g) => {
    let s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    let r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url), 'code=wrong'));
    assert.equal(r.ok, false);
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'failed');
    g.state.omitRefreshToken = true;
    s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.reason, 'norefresh');
    g.state.omitRefreshToken = false;
    g.state.grantedScope = 'https://www.googleapis.com/auth/gmail.readonly';
    s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.reason, 'scope');
    assert.equal(env.service.store.hasMailbox('agent-a'), false);
  });
});

test('loopback: only while pending, on 127.0.0.1, only for this computer, closed when it finishes', async () => {
  await withEnv(async (env, g) => {
    assert.equal(await portOpen(env.port), false, 'nothing listens before a sign-in');
    const s = await env.service.oauth.start({ agent: 'agent-a', local: true });
    assert.equal(s.finishesByItself, true);
    const a = env.service.oauth.listenerAddress();
    assert.equal(a.address, '127.0.0.1', 'bound to 127.0.0.1 only');
    assert.equal(a.port, env.port);
    assert.equal(await portOpen(env.port), true);
    const state = stateOf(s.url);
    // a relayed request (a proxy header) or another Host is refused and leaves the sign-in waiting
    assert.equal((await get(env.port, `/callback?state=${state}&code=good-code`, { 'X-Forwarded-For': '203.0.113.9' })).status, 403);
    assert.equal((await get(env.port, `/callback?state=${state}&code=good-code`, { Host: 'evil.example' })).status, 403);
    assert.equal(tokenCalls(g).length, 0);
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'waiting');
    // a wrong state at this computer: the page says no, the sign-in keeps waiting
    const wrong = await get(env.port, `/callback?state=${'e'.repeat(32)}&code=good-code`);
    assert.equal(wrong.status, 200);
    assert.ok(/not connected/i.test(wrong.body));
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'waiting');
    assert.equal(tokenCalls(g).length, 0);
    // the right address finishes it, and the listener closes
    const ok = await get(env.port, `/callback?state=${state}&code=good-code`);
    assert.equal(ok.status, 200);
    assert.ok(/connected/i.test(ok.body) && !/not connected/i.test(ok.body));
    assert.deepEqual(env.service.oauth.status('agent-a', s.id), { state: 'done', address: 'mailbox-a@example.com' });
    assert.equal(env.service.oauth.listening(), false);
    await sleep(20);
    assert.equal(await portOpen(env.port), false, 'the port is closed after the sign-in');
  });
});

test('loopback: the code way (mode code) or a request not from this computer starts no listener', async () => {
  await withEnv(async (env) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    assert.equal(s.finishesByItself, false);
    assert.equal(env.service.oauth.listening(), false);
    assert.equal(await portOpen(env.port), false);
  });
});

test('loopback: a refused sign-in closes the listener; a replaced one too', async () => {
  await withEnv(async (env) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: true });
    assert.equal(env.service.oauth.listening(), true);
    await get(env.port, `/callback?state=${stateOf(s.url)}&error=access_denied`);
    assert.equal(env.service.oauth.listening(), false);
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'failed');
    await sleep(30);
    const s2 = await env.service.oauth.start({ agent: 'agent-a', local: true });
    assert.equal(env.service.oauth.listening(), true);
    await env.service.oauth.start({ agent: 'agent-a', local: false });
    assert.equal(env.service.oauth.listening(), false, 'a newer sign-in without a listener closes the old one');
    assert.equal(env.service.oauth.status('agent-a', s2.id).state, 'failed');
  });
});

test('a sign-in expires after its lifetime: listener closed, paste refused, state expired', async () => {
  await withEnv(async (env, g) => {   // lifetime 100 ms (below)
    const s = await env.service.oauth.start({ agent: 'agent-a', local: true });
    assert.equal(env.service.oauth.listening(), true);
    await sleep(250);
    assert.equal(env.service.oauth.listening(), false);
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'expired');
    const r = await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.ok, false);
    assert.equal(tokenCalls(g).length, 0);
    assert.equal(await portOpen(env.port), false);
  }, { lifetimeMs: 100 });
});

test('refresh: an expired access token is refreshed 60 s early and the new one is stored encrypted', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    const { store, gmail } = env.service;
    assert.equal(await gmail.getAccessToken('agent-a'), 'at-1', 'still fresh: no refresh');
    assert.equal(tokenCalls(g).filter((r) => r.form.grant_type === 'refresh_token').length, 0);
    const tok = store.readToken('agent-a');
    store.writeToken('agent-a', { ...tok, expiry_date: Date.now() + 30 * 1000 });   // inside the 60 s margin
    assert.equal(await gmail.getAccessToken('agent-a'), 'at-2');
    const refreshes = tokenCalls(g).filter((r) => r.form.grant_type === 'refresh_token');
    assert.equal(refreshes.length, 1);
    assert.equal(refreshes[0].form.refresh_token, 'rt-1');
    assert.equal(store.readToken('agent-a').access_token, 'at-2');
    assert.equal(store.readToken('agent-a').refresh_token, 'rt-1', 'the refresh token is kept');
    assert.ok(!fs.readFileSync(env.file, 'utf8').includes('at-2'));
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
  });
});

test('refresh refused by Google: the mailbox is marked needs_signin and stays that way', async () => {
  await withEnv(async (env, g) => {
    const s = await env.service.oauth.start({ agent: 'agent-a', local: false });
    await env.service.oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    const { store, gmail } = env.service;
    store.writeToken('agent-a', { ...store.readToken('agent-a'), expiry_date: Date.now() - 1000 });
    g.state.refreshRefused = true;
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_signin');
    assert.equal(store.mailboxPublic('agent-a').status, 'needs_signin');
    const before = tokenCalls(g).length;
    await assert.rejects(() => gmail.getAccessToken('agent-a'), (e) => e.code === 'needs_signin');
    assert.equal(tokenCalls(g).length, before, 'no more attempts until the person signs in again');
    // signing in again clears it
    g.state.refreshRefused = false;
    const s2 = await env.service.oauth.start({ agent: 'agent-a', local: false });
    assert.equal((await env.service.oauth.paste('agent-a', s2.id, addr(env, stateOf(s2.url)))).ok, true);
    assert.equal(store.mailboxPublic('agent-a').status, 'connected');
  });
});
