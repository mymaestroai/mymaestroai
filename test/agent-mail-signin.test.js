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

// ── a sign-in or a refresh that was under way when the mailbox changed commits nothing (the mailbox's gen) ──
test('Disconnect while a sign-in is waiting: completing the sign-in afterwards does not connect the mailbox', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    const state = stateOf(s.url);
    store.disconnect('agent-a');   // the store alone (no route): the waiting sign-in must not survive it
    const r = await oauth.paste('agent-a', s.id, addr(env, state));
    assert.equal(r.ok, false);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(tokenCalls(g).length, 0, 'nothing was exchanged with Google');
  });
});

test('the Disconnect route also ends the waiting sign-in: the page that polls hears "failed" and the loopback listener closes', async () => {
  await withEnv(async (env) => {
    const routes = require('../lib/agent-mail/routes');
    const s = await env.service.oauth.start({ agent: 'agent-a', local: true });
    assert.equal(env.service.oauth.listening(), true);
    const r = await routes.handle({ method: 'POST', pathname: '/api/agent-mail/agent-a/disconnect', req: {}, isAdminSession: () => true, readBody: async () => '', service: env.service, agents: () => [{ name: 'agent-a' }] });
    assert.equal(r.status, 200);
    assert.equal(env.service.oauth.listening(), false);
    assert.equal(env.service.oauth.status('agent-a', s.id).state, 'failed');
  }, { atMachine: () => true });
});

test('Disconnect (or a removed client, or another connection) while Google is answering: the sign-in ends as failed and connects nothing', async () => {
  const cases = {
    'disconnect': (store) => store.disconnect('agent-a'),
    'client removed': (store) => store.clearClient(),
    'another connection': (store) => store.connect('agent-a', { address: 'other-box@example.com', token: { access_token: 'at-9', refresh_token: 'rt-1', expiry_date: Date.now() + 3600000 } }),
  };
  for (const [name, change] of Object.entries(cases)) {
    await withEnv(async (env, g) => {
      const { store, oauth } = env.service;
      const s = await oauth.start({ agent: 'agent-a', local: false });
      let hit = 0;
      g.state.onRequest = async (rec) => { if (rec.path === '/token' && !hit++) change(store); };   // Google is asked for the code: the mailbox changes meanwhile
      const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
      assert.equal(r.ok, false, name);
      assert.equal(oauth.status('agent-a', s.id).state, 'failed', name);
      assert.match(oauth.status('agent-a', s.id).error, /nothing was connected/, name);
      if (name === 'another connection') assert.equal(store.mailboxPublic('agent-a').address, 'other-box@example.com', 'the other connection is kept');
      else assert.equal(store.mailboxPublic('agent-a').status, 'none', name);
    });
  }
});

test('the loopback page of a sign-in cancelled by Disconnect connects nothing either', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: true });
    assert.equal(s.finishesByItself, true);
    const state = stateOf(s.url);
    g.state.onRequest = async (rec) => { if (rec.path === '/token') store.disconnect('agent-a'); };
    const page = await get(env.port, `/callback?state=${state}&code=good-code`);
    assert.equal(page.status, 200);
    assert.match(page.body, /Mailbox not connected/);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
  }, { atMachine: () => true });
});

// Sets the world up as "a refresh for agent-a is on its way to Google": the stored token is inside the 60 s margin, and while Google
// answers the refresh the mailbox is disconnected and signed in again (a new token, valid for an hour). after(g) runs last in that hook.
async function refreshRace(env, g, after) {
  const { store, oauth, gmail } = env.service;
  g.state.expiresIn = 1;
  const s = await oauth.start({ agent: 'agent-a', local: false });
  assert.equal((await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)))).ok, true);
  const out = { fresh: null };
  let done = false;
  g.state.onRequest = async (rec) => {
    if (rec.path !== '/token' || !rec.form || rec.form.grant_type !== 'refresh_token' || done) return;
    done = true;
    g.state.expiresIn = 3600;
    store.disconnect('agent-a');
    const s2 = await oauth.start({ agent: 'agent-a', local: false });
    assert.equal((await oauth.paste('agent-a', s2.id, addr(env, stateOf(s2.url)))).ok, true);
    out.fresh = store.readToken('agent-a').access_token;
    after(g);
  };
  // The operation began with the earlier connection: it ends with "changed"; it is never handed the new connection's token.
  try { out.got = await gmail.getAccessToken('agent-a'); } catch (e) { out.err = e; }
  return out;
}

test('a refresh that finishes after a disconnect and a new sign-in does not overwrite the new token, and the operation ends instead of using it', async () => {
  await withEnv(async (env, g) => {
    const out = await refreshRace(env, g, () => {});
    assert.ok(out.fresh, 'the new sign-in happened while the refresh was out');
    assert.equal(env.service.store.readToken('agent-a').access_token, out.fresh, 'the new token is still the stored one');
    assert.equal(out.got, undefined, 'the caller is not given the new connection\'s token');
    assert.equal(out.err && out.err.code, 'changed');
    assert.equal(out.err.message, 'The mailbox was changed while this was running; nothing was done. Try again.');
    assert.equal(env.service.store.mailboxPublic('agent-a').status, 'connected');
  });
});

test('a refresh that Google refuses after a disconnect and a new sign-in does not mark the new mailbox as needing sign-in', async () => {
  await withEnv(async (env, g) => {
    const out = await refreshRace(env, g, (gg) => { gg.state.refreshRefused = true; });   // the old refresh is refused when Google answers it
    assert.equal(env.service.store.mailboxPublic('agent-a').status, 'connected', 'the refusal belonged to the earlier connection');
    assert.equal(env.service.store.readToken('agent-a').access_token, out.fresh);
    assert.equal(out.got, undefined);
    assert.equal(out.err && out.err.code, 'changed');
  });
});

test('a pending sign-in of an agent that was deleted is gone with it (forgetAgent), and completing it connects nothing', async () => {
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: true });
    assert.equal(oauth.listening(), true);
    const state = stateOf(s.url);
    assert.equal(env.service.forgetAgent('agent-a'), true);
    assert.equal(oauth.listening(), false, 'the loopback listener closed');
    assert.equal(store.pendingFor(s.id), null);
    const r = await oauth.paste('agent-a', s.id, addr(env, state));
    assert.equal(r.ok, false);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(tokenCalls(g).length, 0);
  }, { atMachine: () => true });
});

test('a sign-in started for one agent cannot connect a different agent that took its name (the agent\'s identity is checked at the save)', async () => {
  const ids = { 'agent-a': 'box:one' };
  await withEnv(async (env, g) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    ids['agent-a'] = 'box:two';
    const r = await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)));
    assert.equal(r.ok, false);
    assert.equal(store.mailboxPublic('agent-a').status, 'none');
    assert.equal(store.readToken('agent-a'), null);
    void g;
  }, { identityOf: (a) => ids[a] || null });
});

test('the identity of the agent is stored with its mailbox when it connects', async () => {
  const ids = { 'agent-a': 'box:one' };
  await withEnv(async (env) => {
    const { store, oauth } = env.service;
    const s = await oauth.start({ agent: 'agent-a', local: false });
    assert.equal((await oauth.paste('agent-a', s.id, addr(env, stateOf(s.url)))).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(env.file, 'utf8')).mailboxes['agent-a'].identity, 'box:one');
    assert.equal(store.hasMailbox('agent-a'), true);
    ids['agent-a'] = 'box:two';
    assert.equal(store.hasMailbox('agent-a'), false);
  }, { identityOf: (a) => ids[a] || null });
});
