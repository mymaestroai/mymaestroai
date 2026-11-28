'use strict';
// Members' agents may search and read the web by default (owner's request, 2026-11-28); an admin can still refuse it
// for every member (settings.memberPolicy.web), one member (grants.policy.web) or one agent. Shell downloads (curl, wget,
// httpie, xh) from a machine that is not local are web access too, so a refused web holds for an agent with a shell.
// The web never includes this computer or the home network for a member's agent.
const { test } = require('node:test');
const assert = require('node:assert');
const P = require('../lib/tool-policy');

const member = (over = {}) => ({ name: 'kidbot', owner: 'm1', ...over });
const isMemberOwned = (a) => a.owner === 'm1';

function withProviders(providers, fn) {
  P.setMemberProviders(providers);
  try { return fn(); } finally { P.setMemberProviders(null); }
}
const decide = (agent, tool, input, owned = isMemberOwned) => P.decide({ agent, tool, input, isMemberOwned: owned, cwd: '/tmp' });
const bash = (agent, command, owned) => decide(agent, 'Bash', { command }, owned);
const NOT_SET = { memberDefaults: () => ({}), ownerGrants: () => ({}) };
const REFUSED = { memberDefaults: () => ({ web: 'deny' }), ownerGrants: () => ({}) };

test('web is allowed for a member agent when nobody set it; the other member classes stay denied', () => {
  const pol = P.policyFor(member(), { isMemberOwned, ...NOT_SET });
  assert.deepStrictEqual([pol.rules.web, pol.source.web], ['allow', 'role']);
  for (const k of ['read_outside', 'write_outside', 'send', 'admin', 'destroy', 'money']) assert.strictEqual(pol.rules[k], 'deny', k);
});

test('an explicit refusal is kept: install-wide, per member, per agent', () => {
  assert.strictEqual(P.policyFor(member(), { isMemberOwned, ...REFUSED }).rules.web, 'deny');
  assert.strictEqual(P.policyFor(member(), { isMemberOwned, memberDefaults: () => ({}), ownerGrants: () => ({ policy: { web: 'deny' } }) }).rules.web, 'deny');
  assert.strictEqual(P.policyFor(member({ policy: { overrides: { web: 'deny' } } }), { isMemberOwned, ...NOT_SET }).rules.web, 'deny');
  assert.strictEqual(P.policyFor(member(), { isMemberOwned, memberDefaults: () => ({ web: 'ask' }), ownerGrants: () => ({}) }).rules.web, 'ask');
});

test('WebSearch and WebFetch: allowed by default, refused when the owner refuses it', () => {
  withProviders({ ...NOT_SET }, () => {
    assert.deepStrictEqual(['web', 'allow'], [decide(member(), 'WebSearch', { query: 'weather' }).cls, decide(member(), 'WebSearch', { query: 'weather' }).decision]);
    assert.strictEqual(decide(member(), 'WebFetch', { url: 'https://example.org/' }).decision, 'allow');
  });
  withProviders({ ...REFUSED }, () => {
    assert.strictEqual(decide(member(), 'WebSearch', { query: 'weather' }).decision, 'deny');
    assert.strictEqual(decide(member(), 'WebFetch', { url: 'https://example.org/' }).decision, 'deny');
  });
});

test('a member agent never fetches this computer or the home network, even with web allowed', () => {
  withProviders({ memberDefaults: () => ({ web: 'allow' }), ownerGrants: () => ({}) }, () => {
    for (const url of ['http://127.0.0.1:9999/api', 'http://localhost/', 'http://192.168.77.1/', 'http://10.0.0.2/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/']) {
      const d = decide(member(), 'WebFetch', { url });
      assert.deepStrictEqual([d.cls, d.decision], ['web', 'deny'], url);
    }
  });
});

test('shell downloads from the internet are web: refused member refused, allowed member allowed', () => {
  const cmds = ['curl https://example.com', 'curl -sL -o page.html https://example.com/x', 'wget -q https://example.com/f.tar.gz',
    'curl example.com/path', 'http GET https://example.com', 'xh https://example.com'];
  withProviders({ ...REFUSED }, () => {
    for (const c of cmds) assert.deepStrictEqual([bash(member(), c).cls, bash(member(), c).decision], ['web', 'deny'], c);
  });
  withProviders({ ...NOT_SET }, () => {
    for (const c of cmds) assert.deepStrictEqual([bash(member(), c).cls, bash(member(), c).decision], ['web', 'allow'], c);
  });
});

test('local downloads stay reads, and a URL that is only mentioned is not a download', () => {
  withProviders({ ...REFUSED }, () => {
    for (const c of ['curl http://127.0.0.1:8790/health', 'curl -s localhost:9999/api', 'wget http://192.168.250.10/x', 'curl http://10.1.2.3/']) {
      assert.strictEqual(bash(member(), c).cls, 'read', c);
    }
    for (const c of ['grep -r https://example.com notes.txt', 'echo https://example.com', 'python3 -m http.server --help']) {
      assert.notStrictEqual(bash(member(), c).cls, 'web', c);
    }
  });
});

test('lead and worker agents: a download is web, which their roles allow', () => {
  const notMember = () => false;
  for (const agent of [{ name: 'boss', lead: true }, { name: 'helper', category: 'worker' }]) {
    const d = bash(agent, 'curl https://example.com', notMember);
    assert.deepStrictEqual([d.cls, d.decision], ['web', 'allow'], agent.name);
  }
});

test('HTTP writes keep their own classes', () => {
  withProviders({ ...NOT_SET }, () => {
    assert.strictEqual(bash(member(), 'curl -X POST https://example.com/api -d x=1').cls, 'send');
    assert.strictEqual(bash(member(), 'curl -X POST http://127.0.0.1:9999/api -d x=1').cls, 'write_inside');
  });
});
