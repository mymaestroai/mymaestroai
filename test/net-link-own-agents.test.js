'use strict';
// Agents a link account (user.kind 'link': a remote install or device, no sign-in) owns: always boxed, a fixed narrow policy,
// a cap on how many it may have, and no request_agent tool. People's agents are unchanged.
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-link-own-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const auth = L('auth');
const settings = L('settings');
const shares = L('net/shares');
const tp = L('tool-policy');
const { createSandbox } = L('sandbox');
const sdkChat = L('sdk-chat');
const agentsLib = L('agents');

// ── stand-ins: the accounts, the net switch, the share files ──
const USERS = {
  'u-owner': { id: 'u-owner', role: 'admin' },
  'u-sam': { id: 'u-sam', role: 'member', grants: { policy: { web: 'allow', send: 'allow', read_outside: 'allow', write_outside: 'allow' } } },
  'u-link-a': { id: 'u-link-a', kind: 'link', linkId: 'link-a-id', role: 'member', grants: { policy: { web: 'allow', send: 'allow' } } },
  'u-link-c': { id: 'u-link-c', kind: 'link', linkId: 'link-c-id', role: 'member' },
  'u-link-d': { id: 'u-link-d', kind: 'link', linkId: 'link-d-id', role: 'member' },
};
const realAuth = auth.getAuth();   // the throwaway install's own (empty) accounts; only these three answers are replaced
const stubs = {
  getUser: (id) => USERS[id] || null,
  admins: () => Object.values(USERS).filter(u => u.role === 'admin' && u.kind !== 'link'),
  accountsKnown: () => true,
};
auth.getAuth = () => new Proxy(realAuth, { get: (t, k) => (k in stubs ? stubs[k] : t[k]) });
let netOn = true;
const realGet = settings.getSetting;
settings.getSetting = (k, d) => (k === 'net' ? { enabled: netOn } : k === 'memberPolicy' ? { web: 'allow', send: 'allow', read_outside: 'allow', write_outside: 'allow' } : realGet(k, d));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-link-own-'));
let shareMap = {};
const writeShares = () => {
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify({ links: ['a', 'c', 'd'].map(x => ({ id: `link-${x}-id`, name: `Link ${x}`, kind: 'install', userId: `u-link-${x}`, role: 'dialer', state: 'active', created: 1 })) }));
  fs.writeFileSync(path.join(dir, 'shares.json'), JSON.stringify({ shares: shareMap }));
};
shares.setDirForTests(dir);
shares.setAgentsLoaderForTests(() => []);
const share = (max, grants = {}) => ({ agents: [], ownAgentsMax: max, ownAgentGrants: { web: !!grants.web, send: !!grants.send } });

// ── boxed ──
test('an agent a link account owns is always boxed, whatever its own sandbox setting says', () => {
  const box = createSandbox({ docker: async () => ({ stdout: '', stderr: '' }), isLinkOwned: (a) => !!a && a.owner === 'u-link-a' });
  for (const sandbox of [undefined, 'inherit', 'off', 'container']) assert.strictEqual(box.mode({ name: 'x', owner: 'u-link-a', sandbox }), 'container', String(sandbox));
  assert.strictEqual(box.mode({ name: 'y', owner: 'u-owner', sandbox: 'off' }), 'off', 'an admin\'s agent keeps its setting');
  assert.strictEqual(box.mode({ name: 'z', owner: 'u-sam', sandbox: 'off' }), 'off', 'a member\'s agent keeps its setting');
  assert.strictEqual(createSandbox({ docker: async () => ({}) }).mode({ name: 'x', owner: 'u-link-a', sandbox: 'off' }), 'off', 'nothing injected: as before');
});

test('the hub\'s own sandbox boxes a link-owned agent (wired to the accounts)', () => {
  const sb = L('sandbox').getSandbox();
  assert.strictEqual(sb.isSandboxed({ name: 'x', owner: 'u-link-a', sandbox: 'off' }), true);
  assert.strictEqual(sb.isSandboxed({ name: 'y', owner: 'u-owner', sandbox: 'off' }), false);
});

// ── policy ──
const pol = (agent, extra = {}) => tp.policyFor(agent, {
  isMemberOwned: (a) => !!a.owner && a.owner !== 'u-owner',
  memberDefaults: () => settings.getSetting('memberPolicy'),
  ownerGrants: (id) => (USERS[id] || {}).grants || {},
  accountsKnown: () => true, ownerKnown: (id) => !!USERS[id], ownerUser: (id) => USERS[id] || null, ...extra });
const CLASSES = ['web', 'send', 'read_outside', 'write_outside'];

test('link-owned policy: web, send, read_outside, write_outside denied; memberPolicy, the owner\'s grants and the agent\'s overrides are ignored', () => {
  shareMap = { 'link-a-id': share(1) }; writeShares();
  const agent = { name: 'l1', owner: 'u-link-a', policy: { overrides: { web: 'allow', write_outside: 'allow', send: 'ask' } } };
  const p = pol(agent);
  assert.strictEqual(p.role, 'member');
  for (const k of CLASSES) assert.strictEqual(p.rules[k], 'deny', k);
  for (const k of ['admin', 'destroy', 'money']) assert.strictEqual(p.rules[k], 'deny', k);
  // a member in the same setting gets what the hub, the grants and the agent say
  const m = pol({ name: 'm1', owner: 'u-sam', policy: { overrides: { web: 'ask' } } });
  assert.strictEqual(m.rules.read_outside, 'allow');
  assert.strictEqual(m.rules.web, 'ask', 'the agent\'s own override still wins for a person');
});

test('link-owned policy: web and send open only with the link\'s ownAgentGrants', () => {
  shareMap = { 'link-a-id': share(1, { web: true }) }; writeShares();
  const agent = { name: 'l1', owner: 'u-link-a' };
  let p = pol(agent);
  assert.strictEqual(p.rules.web, 'allow'); assert.strictEqual(p.rules.send, 'deny');
  assert.strictEqual(p.rules.read_outside, 'deny'); assert.strictEqual(p.rules.write_outside, 'deny');
  shareMap = { 'link-a-id': share(1, { send: true }) }; writeShares();
  p = pol(agent);
  assert.strictEqual(p.rules.web, 'deny'); assert.strictEqual(p.rules.send, 'allow');
  for (const k of ['admin', 'destroy', 'money']) assert.strictEqual(p.rules[k], 'deny', k);
});

test('link-owned policy: an unreadable share or owner means everything in the decided classes is denied', () => {
  shareMap = { 'link-a-id': share(1, { web: true, send: true }) }; writeShares();
  const agent = { name: 'l1', owner: 'u-link-a' };
  assert.strictEqual(pol(agent).rules.web, 'allow', 'sanity');
  fs.writeFileSync(path.join(dir, 'shares.json'), '{ broken');
  for (const k of CLASSES) assert.strictEqual(pol(agent).rules[k], 'deny', `share unreadable: ${k}`);
  writeShares();
  for (const k of CLASSES) assert.strictEqual(pol(agent, { sharesOf: () => { throw new Error('x'); } }).rules[k], 'deny', `share throws: ${k}`);
  for (const k of CLASSES) assert.strictEqual(pol(agent, { ownerUser: () => { throw new Error('x'); } }).rules[k], 'deny', `owner throws: ${k}`);
});

// ── the cap ──
const agentsFile = path.join(ISO.data, 'agents.json');
test('creating an agent for a link account: refused at the cap, allowed one below it, refused with the net off or without a share', async () => {
  fs.writeFileSync(agentsFile, JSON.stringify([]));
  shareMap = { 'link-c-id': share(2) }; writeShares(); netOn = true;
  const WHY = 'This link may not have more agents of its own here.';
  const one = await agentsLib.createAgent('clerk_one', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-link-c');
  assert.strictEqual(one.success, true, JSON.stringify(one));
  const two = await agentsLib.createAgent('clerk_two', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-link-c');
  assert.strictEqual(two.success, true, 'at the cap minus one: allowed');
  const three = await agentsLib.createAgent('clerk_three', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-link-c');
  assert.deepStrictEqual([three.success, three.error], [false, WHY]);
  assert.ok(!agentsLib.loadAgentsFromDisk().some(a => a.name === 'clerk_three'));
  // no share at all = 0
  const none = await agentsLib.createAgent('clerk_none', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-link-d');
  assert.deepStrictEqual([none.success, none.error], [false, WHY]);
  // net off
  shareMap = { 'link-c-id': share(5) }; writeShares(); netOn = false;
  const off = await agentsLib.createAgent('clerk_off', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-link-c');
  assert.deepStrictEqual([off.success, off.error], [false, WHY]);
  // people are not limited by any of this
  const sam = await agentsLib.createAgent('sam_helper', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-sam');
  assert.strictEqual(sam.success, true, JSON.stringify(sam));
  const adm = await agentsLib.createAgent('helper_admin', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-owner');
  assert.strictEqual(adm.success, true, JSON.stringify(adm));
  netOn = true;
});

test('handing an agent to a link account through the owner field counts against its cap; clones too', async () => {
  netOn = true; shareMap = { 'link-c-id': share(2), 'link-a-id': share(1) }; writeShares();
  // link-c already owns clerk_one and clerk_two (the test above): a third by hand-over is refused
  const r = await agentsLib.updateAgentField('helper_admin', { owner: 'u-link-c' }, {});
  assert.strictEqual(r.success, false); assert.strictEqual(r.error, 'This link may not have more agents of its own here.');
  assert.strictEqual(agentsLib.loadAgentsFromDisk().find(a => a.name === 'helper_admin').owner, 'u-owner');
  // a link below its cap may receive one; the same owner again changes nothing
  const ok = await agentsLib.updateAgentField('helper_admin', { owner: 'u-link-a' }, {});
  assert.strictEqual(ok.success, true, JSON.stringify(ok));
  const again = await agentsLib.updateAgentField('helper_admin', { owner: 'u-link-a' }, {});
  assert.strictEqual(again.success, true, 'unchanged owner is not counted against itself');
  // a person as the new owner: as before
  assert.strictEqual((await agentsLib.updateAgentField('helper_admin', { owner: 'u-sam' }, {})).success, true);
  // a clone keeps its source's owner: link-c is at its cap
  const c = await agentsLib.cloneAgent('clerk_one', 'clerk_copy');
  assert.strictEqual(c.success, false); assert.strictEqual(c.error, 'This link may not have more agents of its own here.');
});

// ── request_agent ──
test('request_agent is not offered to an agent a link account owns, and stays for every other agent (both tool lists)', async () => {
  fs.writeFileSync(agentsFile, JSON.stringify([
    { name: 'link-own', display: 'Link Own', model: 'claude-sdk/claude-sonnet-5-5', category: 'worker', owner: 'u-link-a' },
    { name: 'sam-own', display: 'Sam Own', model: 'claude-sdk/claude-sonnet-5-5', category: 'worker', owner: 'u-sam' },
    { name: 'plain-one', display: 'Plain One', model: 'claude-sdk/claude-sonnet-5-5', category: 'primary', lead: true },
  ], null, 2));
  agentsLib.getAgentsSync(true);   // the list is cached for a few seconds: read the file just written
  const fakeRes = () => ({ events: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } });
  const fakeSdk = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
  const { getWorkspaceTools, requestAgentOffered } = sdkChat.__forOwner;
  const { buildHubMcpServer } = sdkChat.__askUser;
  assert.strictEqual(requestAgentOffered('link-own'), false);
  for (const [name, want] of [['link-own', false], ['sam-own', true], ['plain-one', true]]) {
    const gateway = getWorkspaceTools(name, fakeRes(), 0).map(t => t.name);
    assert.strictEqual(gateway.includes('request_agent'), want, `gateway list, ${name}`);
    assert.ok(gateway.includes('rename_me'), 'the neighbouring tools stay');
    const hub = (await buildHubMcpServer(name, fakeRes(), fakeSdk, {})).tools.map(t => t.name);
    assert.strictEqual(hub.includes('request_agent'), want, `Claude/Codex list, ${name}`);
    assert.ok(hub.includes('rename_me'));
  }
});

// ── ruling R12: a link's files live only in data/net/links/<id>/files ──
// as lib/policy-gate calls it (the member branch runs only when the caller says the agent is member-owned)
const GATE = { isMemberOwned: (a) => !!a.owner && a.owner !== 'u-owner' };
test('R12: a link account and the agents it owns use the link\'s folder, never users/<id>/files; people unchanged', () => {
  const { createFiles } = L('files');
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'net-link-files-'));
  const files = createFiles({ hubHome, getUser: (id) => USERS[id] || null });
  const linkDir = shares.linkFilesDir('link-a-id');
  assert.strictEqual(linkDir, path.join(dir, 'links', 'link-a-id', 'files'));
  assert.strictEqual(files.rootFor('u-link-a'), linkDir);
  assert.strictEqual(files.rootForAgent({ name: 'helper', owner: 'u-link-a' }, { memberOwned: true }), linkDir);
  assert.strictEqual(files.rootFor('u-sam'), path.join(hubHome, 'users', 'u-sam', 'files'), 'a member: as before');
  assert.strictEqual(files.rootForAgent({ name: 'clerk', owner: 'u-sam' }, { memberOwned: true }), path.join(hubHome, 'users', 'u-sam', 'files'));
  assert.throws(() => shares.linkFilesDir('../x'), /bad link id/);
});

test('R12: the policy roots of a link-owned agent hold the link\'s folder and not users/<owner>; its box mounts the link folder', () => {
  const linkDir = shares.linkFilesDir('link-a-id');
  const roots = tp.policyFor({ name: 'helper', owner: 'u-link-a' }, GATE).roots;
  assert.ok(roots.includes(linkDir), 'link folder is a root');
  assert.ok(!roots.some(r => r.includes(`${path.sep}users${path.sep}u-link-a`)), 'no users/<owner> root');
  const samRoots = tp.policyFor({ name: 'clerk', owner: 'u-sam' }, GATE).roots;
  assert.ok(samRoots.some(r => r.endsWith(path.join('users', 'u-sam'))), 'a member\'s agent: as before');
  fs.mkdirSync(linkDir, { recursive: true });
  const box = createSandbox({ docker: async () => ({ stdout: '', stderr: '' }), linkFilesFor: (a) => (a.owner === 'u-link-a' ? linkDir : null) });
  assert.ok(box.mountsFor({ name: 'helper', owner: 'u-link-a' }).includes(linkDir));
  assert.ok(!box.mountsFor({ name: 'clerk', owner: 'u-sam' }).includes(linkDir));
});

test('a link account\'s agents get no consult grants, whatever users.json holds', () => {
  const opts = { ownerGrants: () => ({ consult: ['clerk'] }) };
  assert.deepStrictEqual(tp.consultGrantsFor({ name: 'helper', owner: 'u-link-a' }), []);
  assert.deepStrictEqual(tp.consultGrantsFor({ name: 'clerk', owner: 'u-sam' }, opts), ['clerk'], 'a person: as before');
});

test('review r1: an account lookup that fails is not a free pass (request_agent, box, cap); a link-owned agent\'s roots are its workspace and link folder only', async () => {
  const real = stubs.getUser;
  stubs.getUser = () => { throw new Error('accounts unreadable'); };
  try {
    assert.strictEqual(sdkChat.__forOwner.requestAgentOffered('sam-own'), false, 'an owner that cannot be looked up: no request_agent');
    assert.strictEqual(sdkChat.__forOwner.requestAgentOffered('plain-one'), true, 'the house\'s agent: as before');
    assert.strictEqual(L('sandbox').getSandbox().isSandboxed({ name: 'x', owner: 'u-anyone', sandbox: 'off' }), true, 'boxed when the owner cannot be looked up');
    fs.writeFileSync(agentsFile, JSON.stringify([]));
    const r = await agentsLib.createAgent('clerk_err', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', 'u-anyone');
    assert.deepStrictEqual([r.success, r.error], [false, 'This link may not have more agents of its own here.']);
  } finally { stubs.getUser = real; }
  const roots = tp.policyFor({ name: 'helper', owner: 'u-link-a' }, GATE).roots;
  assert.deepStrictEqual(roots.sort(), [path.join(tp.HUB_ROOT || path.dirname(ISO.lib), 'workspaces', 'helper'), shares.linkFilesDir('link-a-id')].sort());
});
