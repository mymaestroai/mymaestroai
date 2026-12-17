'use strict';
// Ruling R17: removing a link. The link becomes 'removed' first (access ends), then the registered steps run in order; D's own
// steps drop the share, archive the link's own agents (as an agent delete does) and delete the link account. A throwaway install:
// nothing under the real data/ is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-link-removal-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const settings = L('settings');
const realGet = settings.getSetting;
settings.getSetting = (k, d) => (k === 'net' ? { enabled: true } : realGet(k, d));
const auth = L('auth');
const shares = L('net/shares');
const accounts = L('net/accounts');
const removal = L('net/removal');
const agentsLib = L('agents');
const access = L('access');
removal.setLogForTests(() => {});

const LINK_ID = 'link-rm-0001';
const work = L('net/work-tools');
// a stand-in link box: the 'files' step removes the link's containers through it (never the real Docker)
const fakeBox = { removed: [], fails: false, removeLink: async (id) => { fakeBox.removed.push(id); if (fakeBox.fails) throw new Error('could not remove the box: permission denied'); } };
work.setBoxForTests(fakeBox);

test('D\'s removal steps: the share leaves, the link\'s own agents are archived, its account is deleted; the house\'s agents stay', async () => {
  fs.mkdirSync(path.join(ISO.data, 'net'), { recursive: true });
  shares.setDirForTests(path.join(ISO.data, 'net'));
  const made = accounts.createForLink({ id: LINK_ID, name: 'Link RM' });
  assert.strictEqual(made.ok, true, JSON.stringify(made));
  const userId = made.user.id;
  shares.saveLink({ id: LINK_ID, name: 'Link RM', kind: 'install', userId, role: 'dialer', state: 'active' });
  shares.setShare(LINK_ID, { agents: [], ownAgentsMax: 1 });
  const own = await agentsLib.createAgent('rmhelper', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', userId);
  assert.strictEqual(own.success, true, JSON.stringify(own));
  const house = await agentsLib.createAgent('rmhouse', 'claude-sdk/claude-sonnet-5-5', null, null, 'specialist', null);
  assert.strictEqual(house.success, true, JSON.stringify(house));
  const linkUser = auth.getAuth().getUser(userId);
  assert.ok(access.canAccessAgent(linkUser, 'rmhelper', { agents: agentsLib.loadAgentsFromDisk() }), 'reaches its own agent before removal');

  assert.ok(removal.stepNames().indexOf('link-share') < removal.stepNames().indexOf('link-own-agents'));
  assert.ok(removal.stepNames().indexOf('link-own-agents') < removal.stepNames().indexOf('link-account'), 'the account goes last');

  const r = await shares.removeLink(LINK_ID);
  assert.deepStrictEqual(r, { removed: true, failed: [] });
  assert.strictEqual(shares.getLink(LINK_ID).state, 'removed');
  assert.strictEqual(shares.sharesOf(LINK_ID, { anyState: true }), null, 'the share is gone');
  const names = agentsLib.loadAgentsFromDisk().map((a) => a.name);
  assert.ok(!names.includes('rmhelper'), 'the link\'s own agent is archived');
  assert.ok(names.includes('rmhouse'), 'the house\'s agent stays');
  assert.strictEqual(accounts.userForLink(LINK_ID), null, 'the link account is deleted');
  assert.strictEqual(access.canAccessAgent(linkUser, 'rmhouse', { agents: agentsLib.loadAgentsFromDisk() }), false);
});

test('removal: the files step fails (and is kept for a retry) when a container cannot be removed; the host folder stays', async () => {
  const dataDir = path.dirname(removal.netDir());
  const dir = path.join(dataDir, 'net', 'links', 'link-rm-0002');
  fs.mkdirSync(path.join(dir, 'knowledge-x'), { recursive: true });
  fakeBox.fails = true;
  try {
    const r = await removal.runSteps('link-rm-0002', null, ['files']);
    assert.deepStrictEqual(r.failed.map((f) => f.step), ['files']);
    assert.match(r.failed[0].error, /could not remove/);
    assert.ok(fs.existsSync(dir), 'the folder stays so the step is retried');
    assert.ok(removal.stepNames().includes('files'));
    fakeBox.fails = false;
    const ok = await removal.runSteps('link-rm-0002', null, ['files']);
    assert.deepStrictEqual(ok.failed, []);
    assert.ok(!fs.existsSync(dir));
    assert.ok(fakeBox.removed.includes('link-rm-0002'));
  } finally { fakeBox.fails = false; }
});

test('the hub retries failed removal steps at start, only with MyMaestroNet on (server.js)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = src.indexOf("require('./lib/net/removal').retryPending()");
  assert.ok(at > 0);
  const line = src.slice(src.lastIndexOf('\n', at), src.indexOf('\n', at));
  assert.match(line, /if \(require\('\.\/lib\/net\/enabled'\)\.isOn\(\)\)/);
});

test('removal steps run in the fixed order (R17), whatever order they were registered in', () => {
  const removal = require('../lib/net/removal');
  const before = removal.stepNames();
  removal.clearForTests();
  try {
    for (const n of ['link-account', 'zzz', 'files', 'tasks', 'model-tasks', 'connection', 'aaa', 'link-own-agents', 'conversations', 'link-share']) removal.onRemove(n, () => {});
    assert.deepStrictEqual(removal.stepNames(), ['connection', 'tasks', 'model-tasks', 'conversations', 'link-share', 'link-own-agents', 'link-account', 'files', 'zzz', 'aaa']);
    assert.deepStrictEqual(removal.ORDER.slice(), ['connection', 'tasks', 'model-tasks', 'conversations', 'link-share', 'link-own-agents', 'link-account', 'files']);
  } finally { removal.clearForTests(); void before; }
});
