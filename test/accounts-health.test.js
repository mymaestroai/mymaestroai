'use strict';
// When the accounts file can't be read, the owner sees it: a critical item in the setup checklist (and so the red admin banner),
// which goes away by itself once the file reads (lib/readiness check() asks lib/auth accountsProblem each time).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('accounts-health-iso-');
const { createReadiness } = require(path.join(ISO.lib, 'readiness'));
const { createAuth } = require(path.join(ISO.lib, 'auth'));

const owned = [{ name: 'helper', owner: 'sam', model: 'gateway/x' }];
const plain = [{ name: 'studio', model: 'gateway/x' }];
const itemOf = async (problem, agents) => {
  const r = createReadiness({ accountsProblem: () => problem, agents: async () => agents });
  const res = await r.check();
  return (res.items || []).find((i) => i.id === 'accounts-file') || null;
};

test('an unreadable accounts file is a critical item with the plain line', async () => {
  const it = await itemOf('unreadable', plain);
  assert.ok(it);
  assert.strictEqual(it.level, 'critical');
  assert.strictEqual(it.title, "Your Maestro can't read its accounts file, so agents' outside access is paused until it's fixed");
  assert.match(it.detail, /can't be read/);
  assert.match(it.fix, /goes away by itself/);
});

test('a missing accounts file is critical only when some agent has an owner (a fresh install stays quiet)', async () => {
  assert.strictEqual((await itemOf('missing', owned)).level, 'critical');
  assert.strictEqual(await itemOf('missing', plain), null);
});

test('readable accounts: no item', async () => {
  assert.strictEqual(await itemOf(null, owned), null);
});

test('auth accountsProblem: missing, unreadable, then null once a good file is read (the item clears by itself)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-health-'));
  const a = createAuth({ dataDir: d, log: () => {} });
  assert.strictEqual(a.accountsProblem(), 'missing');
  fs.writeFileSync(path.join(d, 'users.json'), '{ broken');
  assert.strictEqual(a.accountsProblem(), 'unreadable');
  fs.writeFileSync(path.join(d, 'users.json'), JSON.stringify({ version: 1, users: [], invites: [] }));
  assert.strictEqual(a.accountsProblem(), null);
});

test('the hub wires readiness to auth.accountsProblem (unknown on any error)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'readiness.js'), 'utf8');
  assert.match(src, /accountsProblem: \(\) => \{ try \{ return auth\.accountsProblem\(\); \} catch \{ return 'unreadable'; \} \}/);
});

test('review r1: an unreadable accounts file shows only its own item, not "No admin account yet" or a two-factor summary', async () => {
  const { createReadiness } = require(path.join(ISO.lib, 'readiness'));
  const res = await createReadiness({ accountsProblem: () => 'unreadable', hasUsers: () => false, agents: async () => plain }).check();
  const ids = (res.items || []).map((i) => i.id);
  assert.ok(ids.includes('accounts-file'));
  assert.ok(!ids.includes('accounts'), 'no "No admin account yet" pointing to /welcome');
  const missing = await createReadiness({ accountsProblem: () => 'missing', hasUsers: () => false, agents: async () => plain }).check();
  assert.ok(missing.items.some((i) => i.id === 'accounts' && i.title === 'No admin account yet'), 'a fresh install still gets it');
});
