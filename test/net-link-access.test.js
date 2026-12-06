'use strict';
// A link account (user.kind 'link': a remote install or device, no sign-in) reaches its own agents and the agents shared with its
// link, only while MyMaestroNet is on; never through sharedWith; never an admin. People (admins, members) are unchanged.
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-link-access-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const access = L('access');
const shares = L('net/shares');
const settings = L('settings');

// The net switch and the wallet list are settings; everything else reads through.
const realGet = settings.getSetting;
let netOn = true;
settings.getSetting = (k, d) => (k === 'net' ? { enabled: netOn } : k === 'walletAgents' ? ['trader'] : realGet(k, d));

const AGENTS = [
  { name: 'alpha', owner: 'u-owner' },
  { name: 'beta', owner: 'u-owner' },
  { name: 'gamma', owner: 'u-owner' },
  { name: 'solo', owner: 'u-owner', isolated: true },
  { name: 'trader', owner: 'u-owner' },
  { name: 'keepme', owner: 'u-owner' },
  { name: 'sam-agent', owner: 'u-sam', sharedWith: ['u-link-a'] },
  { name: 'link-own', owner: 'u-link-a' },
  { name: 'link-b-own', owner: 'u-link-b' },
  { name: 'infra' },
];
shares.setAgentsLoaderForTests(() => AGENTS);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-link-access-'));
const entry = (agent) => ({ agent, level: 'answer', knowledge: 'persona', connectors: [], model: null, onBusy: 'reject', limits: {} });
function setNet(state = 'active', agents = ['alpha', 'solo', 'trader', 'keepme']) {
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify({ links: [
    { id: 'link-a-id', name: 'Link A', kind: 'install', userId: 'u-link-a', role: 'dialer', state, created: 1 },
    { id: 'link-b-id', name: 'Link B', kind: 'device', userId: 'u-link-b', role: 'dialer', state: 'active', created: 1 },
  ] }));
  fs.writeFileSync(path.join(dir, 'shares.json'), JSON.stringify({ shares: { 'link-a-id': { agents: agents.map(entry), ownAgentsMax: 1, ownAgentGrants: { web: false, send: false } } } }));
}
shares.setDirForTests(dir);
// owners resolve through the accounts (review r1): the house's admin, a member, two link accounts
const OWNERS = { 'u-owner': { id: 'u-owner', role: 'admin' }, 'u-sam': { id: 'u-sam', role: 'member' },
  'u-link-a': { id: 'u-link-a', kind: 'link', linkId: 'link-a-id', role: 'member' }, 'u-link-b': { id: 'u-link-b', kind: 'link', linkId: 'link-b-id', role: 'member' } };
shares.setOwnerLookupForTests((id) => OWNERS[id] || null);

const linkA = { id: 'u-link-a', kind: 'link', linkId: 'link-a-id', role: 'member' };
const linkAdminRole = { id: 'u-link-a', kind: 'link', linkId: 'link-a-id', role: 'admin' };
const member = { id: 'u-sam', role: 'member' };
const admin = { id: 'u-owner', role: 'admin' };
const names = (l) => l.map(a => a.name).sort();
const ctx = { agents: AGENTS };

test('a link with an active share sees exactly the shared agents plus its own', () => {
  netOn = true; setNet();
  // 'solo' (isolated), 'trader' (wallet) and 'keepme' (kept on this computer) are listed in the share but are not shareable
  settings.getSetting = (k, d) => (k === 'net' ? { enabled: netOn } : k === 'walletAgents' ? ['trader'] : k === 'autoClassifier' ? { keepOnBox: ['keepme'] } : realGet(k, d));
  assert.deepStrictEqual(names(access.visibleAgents(linkA, AGENTS)), ['alpha', 'link-own']);
  assert.strictEqual(access.canAccessAgent(linkA, 'alpha', ctx), true);
  assert.strictEqual(access.canAccessAgent(linkA, 'link-own', ctx), true);
  assert.strictEqual(access.canAccessAgent(linkA, 'beta', ctx), false, 'not shared');
  assert.strictEqual(access.canAccessAgent(linkA, 'link-b-own', ctx), false, 'another link\'s own agent');
  assert.strictEqual(access.canAccessAgent(linkA, 'infra', ctx), false);
});

test('an agent that is isolated, a wallet agent or kept on this computer is not visible even when listed in the share', () => {
  netOn = true; setNet();
  settings.getSetting = (k, d) => (k === 'net' ? { enabled: netOn } : k === 'walletAgents' ? ['trader'] : k === 'autoClassifier' ? { keepOnBox: ['keepme'] } : realGet(k, d));
  for (const n of ['solo', 'trader', 'keepme']) assert.strictEqual(access.canAccessAgent(linkA, n, ctx), false, n);
});

test('being in sharedWith gives a link account nothing', () => {
  netOn = true; setNet();
  assert.strictEqual(access.canAccessAgent(linkA, 'sam-agent', ctx), false);
  assert.ok(!names(access.visibleAgents(linkA, AGENTS)).includes('sam-agent'));
  assert.strictEqual(access.memberMayUse(linkA, AGENTS.find(a => a.name === 'sam-agent')), false);
  // while a member in the same position still gets it
  assert.strictEqual(access.memberMayUse({ id: 'u-x', role: 'member' }, { name: 'z', owner: 'u-o', sharedWith: ['u-x'] }), true);
});

test('MyMaestroNet off: a link account sees nothing at all, not even its own agents', () => {
  setNet(); netOn = false;
  assert.deepStrictEqual(access.visibleAgents(linkA, AGENTS), []);
  assert.strictEqual(access.canAccessAgent(linkA, 'link-own', ctx), false);
  assert.strictEqual(access.canAccessAgent(linkA, 'alpha', ctx), false);
  assert.deepStrictEqual(access.statusForViewer(linkA, { 'link-own': { activity: 'working' }, alpha: {} }, ctx), {});
  netOn = true;
});

// changed on purpose (review r1): a link that is not active reaches nothing, its own agents included
test('a link that is not active (paused, flagged, removed, needs-confirm) reaches nothing, not even its own agents', () => {
  netOn = true;
  for (const s of ['paused', 'flagged', 'removed', 'needs-confirm', 'pairing']) {
    setNet(s);
    assert.deepStrictEqual(names(access.visibleAgents(linkA, AGENTS)), [], s);
    assert.strictEqual(access.canAccessAgent(linkA, 'link-own', ctx), false, s);
  }
});

test('review r1: access needs the link bound to this very account; a removed link leaves its agents unshareable', () => {
  netOn = true; setNet();
  const impostor = { id: 'u-other', kind: 'link', linkId: 'link-a-id', role: 'member' };
  assert.deepStrictEqual(names(access.visibleAgents(impostor, AGENTS)), []);
  // link A removed from links.json: its own agent stays unshareable (owner resolved through the accounts), so B cannot be given it
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify({ links: [{ id: 'link-b-id', name: 'Link B', kind: 'device', userId: 'u-link-b', role: 'dialer', state: 'active', created: 1 }] }));
  assert.strictEqual(shares.shareable('link-own'), false);
  assert.strictEqual(shares.shareable('sam-agent'), false, 'a member\'s agent is never shareable');
  assert.strictEqual(shares.shareable('alpha'), true);
  assert.strictEqual(shares.shareable('infra'), true, 'the house\'s agents may be shared');
  OWNERS['u-gone'] = undefined;
  assert.strictEqual(shares.shareable({ name: 'orphan', owner: 'u-gone' }), false, 'an owner that cannot be resolved');
});

test('an error reading the share means no access, and statusForViewer follows memberMayUse', () => {
  netOn = true; setNet();
  const status = access.statusForViewer(linkA, { alpha: { activity: 'working' }, beta: {}, 'link-own': {} }, ctx);
  assert.deepStrictEqual(Object.keys(status).sort(), ['alpha', 'link-own']);
  fs.writeFileSync(path.join(dir, 'shares.json'), '{ broken');
  assert.deepStrictEqual(names(access.visibleAgents(linkA, AGENTS)), ['link-own'], 'unreadable share: nothing shared');
  const real = shares.shareFor;
  shares.shareFor = () => { throw new Error('boom'); };
  try { assert.deepStrictEqual(names(access.visibleAgents(linkA, AGENTS)), ['link-own'], 'a throwing lookup: nothing shared'); }
  finally { shares.shareFor = real; }
  const on = settings.getSetting;
  settings.getSetting = () => { throw new Error('settings unreadable'); };   // the net switch cannot be read: off
  try { assert.deepStrictEqual(access.visibleAgents(linkA, AGENTS), []); }
  finally { settings.getSetting = on; }
});

test('a link account is never an admin, whatever its role says', () => {
  assert.strictEqual(access.isAdmin(linkAdminRole), false);
  assert.strictEqual(access.isAdmin(admin), true);
  const req = (u) => ({ hubIdentKind: 'user', hubUser: u });
  assert.strictEqual(access.isAdminSession(req(linkAdminRole)), false);
  assert.strictEqual(access.isAdminSession(req(admin)), true);
  netOn = true; setNet();
  assert.strictEqual(access.canAccessAgent(linkAdminRole, 'beta', ctx), false, 'an admin role does not open every agent');
  assert.deepStrictEqual(names(access.visibleAgents(linkAdminRole, AGENTS)), ['alpha', 'link-own']);
});

test('members and admins are unchanged (sharedWith still works for a member; admins see all)', () => {
  netOn = false; setNet();   // the net switch has no say over people
  assert.deepStrictEqual(names(access.visibleAgents(member, AGENTS)), ['sam-agent']);
  const shared = [...AGENTS, { name: 'for-sam', owner: 'u-owner', sharedWith: ['u-sam'] }];
  assert.deepStrictEqual(names(access.visibleAgents(member, shared)), ['for-sam', 'sam-agent']);
  assert.strictEqual(access.canAccessAgent(member, 'for-sam', { agents: shared }), true);
  assert.strictEqual(access.canAccessAgent(member, 'alpha', { agents: shared }), false);
  assert.strictEqual(access.visibleAgents(admin, shared).length, shared.length);
  assert.strictEqual(access.canAccessAgent(admin, 'link-own', { agents: shared }), true);
  assert.deepStrictEqual(Object.keys(access.statusForViewer(member, { 'for-sam': {}, alpha: {}, 'sam-agent': {} }, { agents: shared })).sort(), ['for-sam', 'sam-agent']);
  netOn = true;
});
