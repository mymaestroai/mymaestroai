'use strict';
// A member's temporary worker (tw-…) inherits its parent's web decision for the Claude client's own WebSearch
// (lib/sdk-chat memberWebRefusedIn): refused parent = refused worker, allowed parent = allowed worker, an admin or lead
// parent is unchanged, and an unknown parent is refused (fail closed).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('member-web-tw-iso-');   // loading lib/sdk-chat creates data folders: never in the real tree
// the member 'sam' must be in a readable accounts file: an unknown owner, or unreadable accounts, are refused (member-fail-closed)
require('fs').writeFileSync(path.join(ISO.data, 'users.json'), JSON.stringify({ version: 1, invites: [], users: [
  { id: 'owner', login: 'owner@example.com', name: 'Owner', role: 'admin' },
  { id: 'sam', login: 'sam@example.com', name: 'Sam', role: 'member' },
] }));
const { memberWebRefusedIn } = require(path.join(ISO.lib, 'sdk-chat'));

const isMemberOwned = (a) => !!(a && a.owner === 'sam');
const virtuals = {
  'tw-allowed-1': { parent: 'helper' },
  'tw-refused-1': { parent: 'helper-noweb' },
  'tw-memberoff-1': { parent: 'helper-off' },
  'tw-lead-1': { parent: 'maestro' },
  'tw-orphan-1': { parent: 'gone' },
  'tw-noparent-1': {},
};
const deps = { getVirtual: (n) => virtuals[n] || null, isMemberOwned, isWalletAgent: () => false };
const agents = [
  { name: 'helper', category: 'specialist', owner: 'sam' },
  { name: 'helper-noweb', category: 'specialist', owner: 'sam', policy: { overrides: { web: 'deny' } } },
  { name: 'maestro', category: 'primary', lead: true },
  { name: 'studio', category: 'specialist' },
];

test('a member parent with web allowed: its temporary worker is allowed, like the parent', () => {
  assert.strictEqual(memberWebRefusedIn('helper', agents, deps), false);
  assert.strictEqual(memberWebRefusedIn('tw-allowed-1', agents, deps), false);
});

test('a member parent with web refused: its temporary worker is refused too', () => {
  assert.strictEqual(memberWebRefusedIn('helper-noweb', agents, deps), true);
  assert.strictEqual(memberWebRefusedIn('tw-refused-1', agents, deps), true);
});

test('an admin or lead parent: the worker gets the same answer as before the change (its own record decides)', () => {
  assert.strictEqual(memberWebRefusedIn('maestro', agents, deps), memberWebRefusedIn('tw-lead-1', agents, deps));
  assert.strictEqual(memberWebRefusedIn('studio', agents, deps), false);
});

test('an unknown parent, a worker without a parent, or an unknown name: refused (fail closed)', () => {
  assert.strictEqual(memberWebRefusedIn('tw-orphan-1', agents, deps), true);
  assert.strictEqual(memberWebRefusedIn('tw-noparent-1', agents, deps), true);
  assert.strictEqual(memberWebRefusedIn('nobody', agents, deps), true);
  assert.strictEqual(memberWebRefusedIn('tw-allowed-1', null, deps), true);
});

test('a lookup that throws is refused (fail closed)', () => {
  const bad = { ...deps, getVirtual: () => { throw new Error('boom'); } };
  assert.strictEqual(memberWebRefusedIn('tw-allowed-1', agents, bad), true);
});

test('the turn path asks memberWebRefused, which goes through memberWebRefusedIn with the temporary-worker lookup (source pin)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /return memberWebRefusedIn\(agentName, require\('\.\/agents'\)\.getAgentsSync\(\) \|\| \[\], \{\s*getVirtual: \(n\) => temporalWorkers\.getVirtual\(n\)/);
  assert.match(src, /!memberWebRefused\(agentName\)\);/);
});
