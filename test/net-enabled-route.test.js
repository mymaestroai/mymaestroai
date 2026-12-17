'use strict';
// POST /api/net/enabled (lib/net/enabled-route): an admin's own session switches MyMaestroNet on or off through lib/settings-apply
// (record OPT-1110), keeping the rest of settings.net. Runs against a throwaway install copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('nenr-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const route = L('net/enabled-route');
const settings = L('settings');
const access = L('access');
const enabled = L('net/enabled');
const SETTINGS_FILE = path.join(inst.data, 'settings.json');

const owner = { id: 'u1', login: 'owner@example.com', name: 'Owner', role: 'admin' };
const sam = { id: 'u2', login: 'sam@example.com', name: 'Sam', role: 'member' };
const sessions = {
  admin: { method: 'POST', hubIdentKind: 'user', hubUser: owner, hubSessionId: 's1' },
  member: { method: 'POST', hubIdentKind: 'user', hubUser: sam },
  token: { method: 'POST', hubIdentKind: 'token', hubToken: { id: 't1' }, hubUser: owner },
  service: { method: 'POST', hubIdentKind: 'service', hubService: true, hubUser: owner },
  pending: { method: 'POST', hubIdentKind: 'user', hubPendingTotp: true, hubUser: owner },
  nobody: { method: 'POST' },
};
const seed = () => { fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ net: { enabled: false, someOtherKey: 'x' } })); settings.reloadSettings && settings.reloadSettings(); };
const onDisk = () => JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));

async function call(who, bodyText, extra = {}) {
  const out = { applied: 0 };
  const res = {};
  const deps = {
    pathname: '/api/net/enabled', readBody: async () => bodyText,
    jsonResponse: (r, status, body) => { out.status = status; out.body = body; },
    isAdminSession: (q) => access.isAdminSession(q), stillAdmin: () => true,
    applyNet: () => { out.applied++; return Promise.resolve(); }, ...extra,
  };
  const handled = await route.handle(sessions[who], res, deps);
  return { handled, ...out };
}

test('another path is not this route', async () => {
  const r = await route.handle({ method: 'POST' }, {}, { pathname: '/api/net/links', jsonResponse: () => assert.fail('no answer') });
  assert.equal(r, false);
});

test('a body that is not {on: true|false} is a 400 and changes nothing', async () => {
  seed();
  for (const b of ['{}', '{"on":"true"}', '{"on":1}', '{"on":null}', '[]', 'nope', '{"enabled":true}']) {
    const r = await call('admin', b);
    assert.equal(r.status, 400, b);
    assert.equal(r.applied, 0);
  }
  assert.deepEqual(onDisk().net, { enabled: false, someOtherKey: 'x' });
});

test('anyone but an admin in their own browser session gets a 403 and nothing is changed', async () => {
  seed();
  for (const who of ['member', 'token', 'service', 'pending', 'nobody']) {
    const r = await call(who, '{"on":true}');
    assert.equal(r.status, 403, who);
  }
  assert.equal(onDisk().net.enabled, false);
  const gone = await call('admin', '{"on":true}', { stillAdmin: () => false });   // the account changed while the body was read
  assert.equal(gone.status, 403);
  assert.equal(onDisk().net.enabled, false);
});

test('an admin turns links on and off; the other settings.net keys are kept; the network is told at once', async () => {
  seed();
  const on = await call('admin', '{"on":true}');
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { ok: true, enabled: true });
  assert.equal(on.applied, 1);
  assert.equal(enabled.isOn(), true);
  assert.deepEqual(onDisk().net, { enabled: true, someOtherKey: 'x' });
  const off = await call('admin', '{"on":false}');
  assert.deepEqual(off.body, { ok: true, enabled: false });
  assert.equal(off.applied, 1);
  assert.equal(enabled.isOn(), false);
  assert.deepEqual(onDisk().net, { enabled: false, someOtherKey: 'x' });
});

test('the change is journaled as a person (the admin)', async () => {
  seed();
  await call('admin', '{"on":true}');
  const e = L('settings-journal').list({ limit: 20 }).find((x) => /net\.enabled/.test(JSON.stringify(x.key || x)));
  assert.ok(e, 'a journal line for net.enabled');
  assert.equal(e.who.kind, 'person');
  assert.equal(e.who.user, owner.id);
});

test('a refusal from the shared apply is a 400 with its words', async () => {
  const r = await call('admin', '{"on":true}', { apply: async () => ({ ok: false, error: 'protected' }) });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'protected');
  assert.equal(r.applied, 0);
});
