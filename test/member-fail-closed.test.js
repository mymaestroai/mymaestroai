'use strict';
// Member refusals hold when the accounts file can't be read (fail closed): lib/auth accountsKnown + lib/tool-policy policyFor.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('member-fail-closed-iso-');   // the policy module reads settings: never the real tree's data/
const { createAuth } = require(path.join(ISO.lib, 'auth'));
const tp = require(path.join(ISO.lib, 'tool-policy'));

const made = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'member-fail-closed-')); made.push(d); return d; };
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* the next run doesn't need it */ } } });
const GOOD = { version: 1, users: [
  { id: 'u-owner', login: 'owner@example.com', name: 'Owner', role: 'admin' },
  { id: 'u-sam', login: 'sam@example.com', name: 'Sam', role: 'member', grants: { policy: { web: 'deny', read_outside: 'deny' } } },
], invites: [] };
const quiet = () => {};

test('auth: no file, a broken file or an unreadable one with nothing read before = accounts not known', () => {
  const d = tmpDir();
  const a = createAuth({ dataDir: d, log: quiet });
  assert.strictEqual(a.accountsKnown(), false, 'missing');
  fs.writeFileSync(path.join(d, 'users.json'), '{ "users": [ broken');
  assert.strictEqual(a.accountsKnown(), false, 'unparsable');
  const d2 = tmpDir();
  fs.writeFileSync(path.join(d2, 'users.json'), '{ half a wri');
  assert.strictEqual(createAuth({ dataDir: d2, log: quiet }).accountsKnown(), false, 'mid-write, fresh process');
});

test('auth: a good file is known; turning unreadable or vanishing afterwards keeps the copy read before (and stays known)', () => {
  const d = tmpDir();
  const f = path.join(d, 'users.json');
  fs.writeFileSync(f, JSON.stringify(GOOD));
  const a = createAuth({ dataDir: d, log: quiet });
  assert.strictEqual(a.accountsKnown(), true);
  assert.ok(a.getUser('u-sam'));
  fs.writeFileSync(f, '{ broken now and longer than before so the stamp moves');
  assert.strictEqual(a.accountsKnown(), true, 'cache kept');
  assert.deepStrictEqual(a.getUser('u-sam').grants.policy, { web: 'deny', read_outside: 'deny' }, 'the cached grants still apply');
  fs.unlinkSync(f);
  assert.strictEqual(a.accountsKnown(), true, 'vanished: cache kept');
});

const member = { name: 'helper', category: 'specialist', owner: 'u-sam' };
const lead = { name: 'maestro', category: 'primary', lead: true, owner: 'u-sam' };
const plain = { name: 'studio', category: 'specialist' };
const memberOpts = (known, grants = {}) => ({
  isMemberOwned: (ag) => !!(ag && ag.owner), isWalletAgent: () => false,
  memberDefaults: () => ({}), ownerGrants: () => grants, accountsKnown: () => known, log: quiet,
});

test('policy: accounts not known = a member\'s agent is refused every class a grant could open', () => {
  const p = tp.policyFor(member, memberOpts(false, { policy: { web: 'allow', read_outside: 'allow', write_outside: 'allow', send: 'allow' } }));
  for (const k of ['web', 'read_outside', 'write_outside', 'send', 'admin', 'destroy', 'money']) assert.strictEqual(p.rules[k], 'deny', k);
  assert.strictEqual(p.source.web, 'accounts-unreadable');
  // the agent's own override cannot open it either
  const own = tp.policyFor({ ...member, policy: { overrides: { web: 'allow' } } }, memberOpts(false));
  assert.strictEqual(own.rules.web, 'deny');
  // a provider that throws is unknown too
  const thr = tp.policyFor(member, { ...memberOpts(true), accountsKnown: () => { throw new Error('boom'); } });
  assert.strictEqual(thr.rules.web, 'deny');
});

test('policy: accounts known = unchanged (role default web allow; the member\'s refusals and grants apply)', () => {
  assert.strictEqual(tp.policyFor(member, memberOpts(true)).rules.web, 'allow');
  assert.strictEqual(tp.policyFor(member, memberOpts(true, { policy: { web: 'deny' } })).rules.web, 'deny');
  assert.strictEqual(tp.policyFor(member, memberOpts(true, { policy: { read_outside: 'allow' } })).rules.read_outside, 'allow');
});

test('policy: the lead and an admin\'s agent are unchanged when the accounts are not known', () => {
  const known = tp.policyFor(lead, memberOpts(true)), unknown = tp.policyFor(lead, memberOpts(false));
  assert.deepStrictEqual(unknown.rules, known.rules, 'the lead keeps today\'s answer');
  const optsNoMember = { ...memberOpts(false), isMemberOwned: () => false };
  assert.deepStrictEqual(tp.policyFor(plain, optsNoMember).rules, tp.policyFor(plain, { ...optsNoMember, accountsKnown: () => true }).rules);
});

test('policy: one plain log line per spell of unknown accounts', () => {
  const lines = [];
  const log = (s) => lines.push(s);
  tp.policyFor(member, { ...memberOpts(true), log });   // known: resets
  tp.policyFor(member, { ...memberOpts(false), log });
  tp.policyFor(member, { ...memberOpts(false), log });
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /users\.json\) could not be read/);
  tp.policyFor(member, { ...memberOpts(true), log });
  tp.policyFor(member, { ...memberOpts(false), log });
  assert.strictEqual(lines.length, 2, 'a new spell logs again');
});

test('the default providers ask lib/auth whether the accounts are known (fail closed on any error)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'tool-policy.js'), 'utf8');
  assert.match(src, /accountsKnown: \(\) => \{ try \{ return require\('\.\/auth'\)\.getAuth\(\)\.accountsKnown\(\) !== false; \} catch \{ return false; \} \}/);
});

test('review r1 (GPT-6): a file that parses but holds no list of accounts is not a reading: unknown, or the good copy kept', () => {
  for (const body of ['{}', '[]', 'null', '{"version":1}', '{"users":"x"}']) {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, 'users.json'), body);
    assert.strictEqual(createAuth({ dataDir: d, log: quiet }).accountsKnown(), false, body);
  }
  const d = tmpDir();
  const f = path.join(d, 'users.json');
  fs.writeFileSync(f, JSON.stringify(GOOD));
  const a = createAuth({ dataDir: d, log: quiet });
  assert.ok(a.getUser('u-sam'));
  fs.writeFileSync(f, '{}                                                        ');
  assert.strictEqual(a.accountsKnown(), true, 'the good copy is kept');
  assert.deepStrictEqual(a.getUser('u-sam').grants.policy.web, 'deny', 'and its refusals still apply');
});

test('review r1: accounts known but the agent\'s owner not in them = refused like unknown accounts; the lead unchanged', () => {
  const opts = { ...memberOpts(true), ownerKnown: () => false };
  const p = tp.policyFor(member, opts);
  for (const k of ['web', 'read_outside', 'write_outside', 'send']) assert.strictEqual(p.rules[k], 'deny', k);
  assert.strictEqual(p.source.web, 'owner-unknown');
  assert.strictEqual(tp.policyFor(member, { ...memberOpts(true), ownerKnown: () => true }).rules.web, 'allow');
  assert.strictEqual(tp.policyFor(member, { ...memberOpts(true), ownerKnown: () => { throw new Error('x'); } }).rules.web, 'deny');
  assert.deepStrictEqual(tp.policyFor(lead, opts).rules, tp.policyFor(lead, memberOpts(true)).rules);
});

test('review r2 (GPT-6): a save over a file that holds no list of accounts is refused; the file stays as it was and the cached refusals hold', () => {
  const d = tmpDir();
  const f = path.join(d, 'users.json');
  fs.writeFileSync(f, JSON.stringify(GOOD));
  const a = createAuth({ dataDir: d, log: quiet });
  assert.ok(a.getUser('u-sam'));
  const bad = '{}                                                              ';
  fs.writeFileSync(f, bad);
  assert.throws(() => a.createUser({ login: 'alex@example.com', name: 'Alex', password: 'a long enough password 1', role: 'member' }), /holds no list of accounts/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), bad, 'byte for byte unchanged');
  assert.strictEqual(a.accountsKnown(), true);
  assert.strictEqual(a.getUser('u-sam').grants.policy.web, 'deny');
});
