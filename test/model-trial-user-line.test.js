'use strict';
// The hub's own log line of a typed prompt says who typed it: person lines carry `user` (the authenticated account id from the
// route's ctx, 'owner' on an install without accounts); the model-trial add-on copies only the owner's own lines by it.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('model-trial-user-line-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});
const AG = { a: 'zz_ul_a', b: 'zz_ul_b', c: 'zz_ul_c', d: 'zz_ul_d' };
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(Object.values(AG).map((name) => ({ name, model: 'claude-sdk/claude-sonnet-5-5', displayName: name }))));
const sdkChat = L('sdk-chat');
const T = sdkChat.__turn;
after(() => { try { T.setTestStreamer(null); } catch {} for (const a of Object.values(AG)) { T.activeResponses.delete(a); T.turnRegistry.delete(a); } });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const mkSink = () => ({ writableEnded: false, destroyed: false, headersSent: false, writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} });
const runTurn = async (body, ctx) => {
  T.setTestStreamer(async () => {});
  await sdkChat.handleChatStream(body, mkSink(), ctx);
  await until(() => !sdkChat.isAgentActive(body.agent), 'idle');
};
const userLines = (agent) => fs.readFileSync(path.join(ISO.data, 'conversations', agent + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.role === 'user');

test('a person line carries user: the account id with accounts, "owner" without; a body can neither set nor change it', async () => {
  await runTurn({ agent: AG.a, message: 'typed by the owner, no accounts' }, { userId: null, service: false, accounts: false, admin: true, person: true, token: false, browser: true });
  const a = userLines(AG.a).pop();
  assert.strictEqual(a.by, 'person'); assert.strictEqual(a.user, 'owner');

  await runTurn({ agent: AG.b, message: 'typed by a signed-in account', user: 'forged-id', by: 'person' }, { userId: 'u-42', service: false, accounts: true, admin: false, person: true, token: false, browser: true });
  const b = userLines(AG.b).pop();
  assert.strictEqual(b.by, 'person'); assert.strictEqual(b.user, 'u-42', 'from ctx, never the body');

  // an install with accounts off ignores any user id the route passes along
  await runTurn({ agent: AG.d, message: 'accounts off but an id present' }, { userId: 'u-1', service: false, accounts: false, admin: true, person: true, token: false, browser: true });
  assert.strictEqual(userLines(AG.d).pop().user, 'owner');
});

// Accounts on: the install owner's line says 'owner' (so the owner's agents get samples), a member's keeps their id, and a failing
// auth lookup falls back to the account id, never 'owner'. Auth is stubbed the way test/connector-access.test.js:206 does: replace
// getAuth on the auth module's exports (sdk-chat reads it lazily, require('./auth').getAuth()).
test('with accounts on, the install owner\'s line says "owner"; a member keeps their id; a failing lookup keeps the id', async () => {
  const authMod = L('auth');
  const real = authMod.getAuth;
  const users = { 'u-own': { id: 'u-own', role: 'admin' }, 'u-mem': { id: 'u-mem', role: 'member' } };
  const ctxOf = (id) => ({ userId: id, service: false, accounts: true, admin: id === 'u-own', person: true, token: false, browser: true });
  try {
    authMod.getAuth = () => ({ getUser: (id) => users[id] || null, isOwner: (u) => !!u && u.id === 'u-own' });
    await runTurn({ agent: AG.a, message: 'owner account types' }, ctxOf('u-own'));
    assert.strictEqual(userLines(AG.a).pop().user, 'owner');
    await runTurn({ agent: AG.b, message: 'member account types' }, ctxOf('u-mem'));
    assert.strictEqual(userLines(AG.b).pop().user, 'u-mem');
    await runTurn({ agent: AG.d, message: 'unknown account types' }, ctxOf('u-gone'));
    assert.strictEqual(userLines(AG.d).pop().user, 'u-gone');

    authMod.getAuth = () => ({ getUser: () => { throw new Error('lookup down'); }, isOwner: () => true });
    await runTurn({ agent: AG.a, message: 'owner account, lookup throws' }, ctxOf('u-own'));
    assert.strictEqual(userLines(AG.a).pop().user, 'u-own');
    authMod.getAuth = () => { throw new Error('auth down'); };
    await runTurn({ agent: AG.b, message: 'getAuth throws' }, ctxOf('u-mem'));
    assert.strictEqual(userLines(AG.b).pop().user, 'u-mem');
  } finally { authMod.getAuth = real; }
});

test('a program\'s line (token, in-process) carries no user', async () => {
  await runTurn({ agent: AG.c, message: 'from a program token', user: 'owner' }, { userId: null, service: false, accounts: false, admin: true, person: false, token: true, browser: false });
  const t = userLines(AG.c).pop();
  assert.strictEqual(t.by, 'program'); assert.ok(!('user' in t));
  await runTurn({ agent: AG.c, message: 'in-process caller' }, undefined);
  const p = userLines(AG.c).pop();
  assert.strictEqual(p.by, 'program'); assert.ok(!('user' in p));
});

test('the add-on copies a line written through the logging path only for its owner id', async () => {
  const { extractSamples } = require('../modules/model-trial/lib/samples.js');
  const file = path.join(ISO.data, 'conversations', AG.b + '.jsonl');
  assert.deepStrictEqual(extractSamples(file, 'u-42'), ['typed by a signed-in account']);
  assert.deepStrictEqual(extractSamples(file, 'owner'), []);
  assert.deepStrictEqual(extractSamples(path.join(ISO.data, 'conversations', AG.a + '.jsonl'), 'owner'), ['owner account types', 'typed by the owner, no accounts']);   // newest first; the first is the owner account's line from the accounts-on test
});
