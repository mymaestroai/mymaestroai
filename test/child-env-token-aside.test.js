'use strict';
// envForAgent keeps CLAUDE_CODE_OAUTH_TOKEN away from the Claude client while a sign-out has set it aside, lead or not.
// Temp folders under os.tmpdir() only; nothing of the real HOME or ~/.claude is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SO = require('../lib/claude-signout');
const hubSecrets = require('../lib/hub-secrets');
const { envForAgent } = require('../lib/child-env');

const made = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'child-env-aside-t-')));
  made.push(d);
  return d;
}
function setup(aside) {
  const home = tmp();
  const f = path.join(home, '.env');
  fs.writeFileSync(f, 'CLAUDE_CODE_OAUTH_TOKEN=stand-in-token\n');
  hubSecrets.loadEnvFile(f, { env: {} });
  const marker = path.join(home, 'marker.json');
  if (aside) fs.writeFileSync(marker, '{"aside":true}\n');
  SO.setMarkerForTests(marker);   // a missing file when not aside
  return home;
}
test.afterEach(() => { hubSecrets._resetForTests(); SO.setMarkerForTests(null); });
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

test('set aside: a non-lead claude agent gets no CLAUDE_CODE_OAUTH_TOKEN', () => {
  const home = setup(true);
  assert.strictEqual(SO.tokenAside(), true);
  const env = envForAgent({ name: 'helper-a' }, { client: 'claude', base: { HOME: home, PATH: '/usr/bin' }, isLead: () => false, set: {} });
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in env));
  assert.strictEqual(env.PATH, '/usr/bin');
});

test('set aside: a lead loses it too, from base and from set', () => {
  const home = setup(true);
  const env = envForAgent({ name: 'lead-a' }, { client: 'claude', base: { HOME: home, PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'old' }, isLead: () => true, set: { CLAUDE_CODE_OAUTH_TOKEN: 'old2' } });
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in env));
  assert.strictEqual(env.HOME, home);
});

test('not set aside: the non-lead env carries the stand-in token as before', () => {
  const home = setup(false);
  assert.strictEqual(SO.tokenAside(), false);
  const env = envForAgent({ name: 'helper-a' }, { client: 'claude', base: { HOME: home, PATH: '/usr/bin' }, isLead: () => false, set: {} });
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, 'stand-in-token');
});

test('client codex is never touched, aside or not', () => {
  const home = setup(true);
  const lead = envForAgent({ name: 'lead-a' }, { client: 'codex', base: { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: 'old' }, isLead: () => true, set: { CLAUDE_CODE_OAUTH_TOKEN: 'old2' } });
  assert.strictEqual(lead.CLAUDE_CODE_OAUTH_TOKEN, 'old2');
  const helper = envForAgent({ name: 'helper-a' }, { client: 'codex', base: { HOME: home, PATH: '/usr/bin' }, isLead: () => false, set: { CLAUDE_CODE_OAUTH_TOKEN: 'kept' } });
  assert.strictEqual(helper.CLAUDE_CODE_OAUTH_TOKEN, 'kept');
});
