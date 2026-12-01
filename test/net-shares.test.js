'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
let SETTINGS = {};
require.cache[settingsPath] = {
  id: settingsPath, filename: settingsPath, loaded: true,
  exports: { getSetting: (k, d) => (k in SETTINGS ? SETTINGS[k] : d) },
};

const shares = require('../lib/net/shares.js');
const { HUB_HOME } = require('../lib/tool-policy.js');

let AGENTS = [];
shares.setAgentsLoaderForTests(() => AGENTS);

let dir;
function fresh() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-shares-'));
  shares.setDirForTests(dir);
  SETTINGS = {};
  AGENTS = [{ name: 'helper' }, { name: 'clerk' }];
}
const LINK = { id: 'link-a-0001', name: 'Link A', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
const SHARE = { agents: [{ agent: 'helper' }] };
function setup(link = LINK, share = SHARE) {
  shares.saveLink(link);
  shares.setShare(link.id, share);
}

test('shareable: true case and every false case', () => {
  fresh();
  assert.strictEqual(shares.shareable('helper'), true);
  assert.strictEqual(shares.shareable({ name: 'helper' }), true);
  assert.strictEqual(shares.shareable('nobody'), false);
  assert.strictEqual(shares.shareable(null), false);
  AGENTS.push({ name: 'tw-1234' });
  assert.strictEqual(shares.shareable('tw-1234'), false);
  AGENTS.push({ name: 'loner', isolated: true });
  assert.strictEqual(shares.shareable('loner'), false);
  AGENTS.push({ name: 'purse' });
  SETTINGS.walletAgents = ['purse'];
  assert.strictEqual(shares.shareable('purse'), false);
  for (const t of ['medical', 'legal']) {
    const a = { name: 'doc_' + t, policy: { roots: [path.join(HUB_HOME, t)] } };
    AGENTS.push(a);
    assert.strictEqual(shares.shareable(a), false, t);
  }
  AGENTS.push({ name: 'kept' });
  SETTINGS.autoClassifier = { keepOnBox: ['kept'] };
  assert.strictEqual(shares.shareable('kept'), false);
  shares.saveLink(LINK);
  // owners resolve through the accounts (review r1): only the house's agents and an admin's are shareable
  shares.setOwnerLookupForTests((id) => ({ boss: { id: 'boss', role: 'admin' }, sam: { id: 'sam', kind: 'link', linkId: 'link-a-0001', role: 'member' }, mia: { id: 'mia', role: 'member' } })[id] || null);
  AGENTS.push({ name: 'sams', owner: 'sam' }, { name: 'other', owner: 'someone' }, { name: 'bosses', owner: 'boss' }, { name: 'mias', owner: 'mia' });
  assert.strictEqual(shares.shareable('sams'), false, 'a link\'s own agent');
  assert.strictEqual(shares.shareable('other'), false, 'an owner that cannot be resolved');
  assert.strictEqual(shares.shareable('mias'), false, 'a member\'s (a person\'s) agent');
  assert.strictEqual(shares.shareable('bosses'), true, 'an admin\'s agent');
  shares.setOwnerLookupForTests(null);
});

test('shareable fails closed on error', () => {
  fresh();
  shares.setAgentsLoaderForTests(() => { throw new Error('boom'); });
  assert.strictEqual(shares.shareable('helper'), false);
  shares.setAgentsLoaderForTests(() => AGENTS);
  assert.strictEqual(shares.shareable({ name: 'helper' }), true);
  SETTINGS.walletAgents = 'not-an-array';
  assert.strictEqual(shares.shareable({ name: 'helper' }), true);
});

test('shareFor: null for each missing condition, entry when all hold', () => {
  fresh();
  assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);   // no link
  setup();
  const e = shares.shareFor('link-a-0001', 'helper');
  assert.strictEqual(e.agent, 'helper');
  assert.strictEqual(e.level, 'answer');
  assert.strictEqual(e.knowledge, 'persona');
  assert.strictEqual(e.onBusy, 'queue');
  assert.strictEqual(e.model, null);
  e.level = 'work';   // a copy
  assert.strictEqual(shares.shareFor('link-a-0001', 'helper').level, 'answer');
  assert.strictEqual(shares.shareFor('link-a-0001', 'clerk'), null);    // not listed
  assert.strictEqual(shares.shareFor('link-zzzzz', 'helper'), null);    // unknown link
  shares.saveLink({ ...LINK, state: 'paused' });
  assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'links.json'), 'utf8'));
  delete raw.links[0].state;
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify(raw));
  assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);   // state missing
  shares.saveLink({ ...LINK, state: 'active' });
  assert.ok(shares.shareFor('link-a-0001', 'helper'));
  AGENTS[0].isolated = true;                                            // not shareable
  assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);
});

test('a share narrowed between two calls applies on the second', () => {
  fresh();
  setup(LINK, { agents: [{ agent: 'helper' }, { agent: 'clerk' }] });
  assert.ok(shares.shareFor('link-a-0001', 'clerk'));
  shares.setShare('link-a-0001', { agents: [{ agent: 'helper' }] });
  assert.strictEqual(shares.shareFor('link-a-0001', 'clerk'), null);
  assert.ok(shares.shareFor('link-a-0001', 'helper'));
});

test('unreadable shares.json: nothing shared, setShare throws, file unchanged', () => {
  fresh();
  setup();
  const f = path.join(dir, 'shares.json');
  for (const bad of ['{ not json', '[]', '{"shares": []}', '{"other": 1}']) {
    fs.writeFileSync(f, bad);
    assert.strictEqual(shares.sharesOf('link-a-0001'), null);
    assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);
    assert.throws(() => shares.setShare('link-a-0001', SHARE));
    assert.throws(() => shares.removeLink('link-a-0001'));
    assert.strictEqual(fs.readFileSync(f, 'utf8'), bad);
  }
});

test('unreadable links.json: reads empty, saveLink throws, file unchanged', () => {
  fresh();
  fs.writeFileSync(path.join(dir, 'links.json'), 'garbage');
  assert.deepStrictEqual(shares.listLinks(), []);
  assert.throws(() => shares.saveLink(LINK));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'links.json'), 'utf8'), 'garbage');
});

test('missing files read as empty', () => {
  fresh();
  assert.deepStrictEqual(shares.listLinks(), []);
  assert.strictEqual(shares.getLink('link-a-0001'), null);
  assert.strictEqual(shares.linkForUser('sam'), null);
  assert.strictEqual(shares.sharesOf('link-a-0001'), null);
});

test('setShare refuses an unknown link; getLink and linkForUser find a saved one', () => {
  fresh();
  assert.throws(() => shares.setShare('link-a-0001', SHARE), /No such link/);
  shares.saveLink(LINK);
  assert.strictEqual(shares.getLink('link-a-0001').name, 'Link A');
  assert.strictEqual(shares.linkForUser('sam').id, 'link-a-0001');
  assert.strictEqual(shares.linkForUser('nobody'), null);
  const l = shares.listLinks(); l.pop();
  assert.strictEqual(shares.listLinks().length, 1);
});

test('saveLink validates and replaces by id; removeLink removes link and share', () => {
  fresh();
  assert.throws(() => shares.saveLink({ ...LINK, id: 'ab' }));
  assert.throws(() => shares.saveLink({ ...LINK, id: 'UPPERCASE1' }));
  assert.throws(() => shares.saveLink({ ...LINK, name: 'x'.repeat(81) }));
  assert.throws(() => shares.saveLink({ ...LINK, kind: 'phone' }));
  assert.throws(() => shares.saveLink({ ...LINK, role: 'boss' }));
  setup();
  shares.saveLink({ ...LINK, name: 'Renamed' });
  assert.strictEqual(shares.listLinks().length, 1);
  assert.strictEqual(shares.getLink('link-a-0001').name, 'Renamed');
  assert.ok(shares.sharesOf('link-a-0001'));
  assert.strictEqual(shares.removeLink('link-a-0001'), true);
  assert.strictEqual(shares.getLink('link-a-0001'), null);
  assert.strictEqual(shares.sharesOf('link-a-0001'), null);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'shares.json'), 'utf8')), { shares: {} });
});

test('validateShare: normalizes a good share', () => {
  const r = shares.validateShare({
    agents: [
      { agent: ' helper ', level: 'work', knowledge: 'set', knowledgeSet: [' a ', 'a', 'b'], connectors: ['x'], model: 'prov/m-1', onBusy: 'reject', limits: { rpm: 5, junk: 1 }, extra: 1 },
      { agent: 'helper' },
      { agent: 'Bad Name' },
      { agent: 'clerk' },
    ],
    models: ['prov/m-1'], events: ['e'], actions: ['a'], limits: { rpm: 10, fileMb: 0, nope: 3 }, ownAgentsMax: 3,
    ownAgentGrants: { web: true }, unknown: 1,
  });
  assert.strictEqual(r.ok, true);
  const s = r.share;
  assert.deepStrictEqual(s.agents.map((a) => a.agent), ['helper', 'clerk']);
  assert.deepStrictEqual(s.agents[0], {
    agent: 'helper', level: 'work', knowledge: 'set', knowledgeSet: ['a', 'b'], connectors: ['x'],
    model: 'prov/m-1', onBusy: 'reject', limits: { rpm: 5 },
  });
  assert.strictEqual(s.agents[1].level, 'answer');
  assert.deepStrictEqual(s.limits, { rpm: 10, fileMb: 0 });
  assert.deepStrictEqual(s.ownAgentGrants, { web: true, send: false });
  assert.strictEqual(s.ownAgentsMax, 3);
  assert.strictEqual('unknown' in s, false);
  const d = shares.validateShare({}).share;
  assert.deepStrictEqual(d, { agents: [], models: [], workers: {}, files: {}, events: [], actions: [], ownAgentsMax: 0, ownAgentGrants: { web: false, send: false }, limits: {} });
});

test('validateShare: each bad case', () => {
  const bad = [
    null, 'x', [],
    { agents: 'helper' },
    { agents: [{ agent: 'helper', level: 'root' }] },
    { agents: [{ agent: 'helper', knowledge: 'all' }] },
    { agents: [{ agent: 'helper', onBusy: 'wait' }] },
    { agents: [{ agent: 'helper', connectors: 'x' }] },
    { agents: [{ agent: 'helper', model: 'no-slash' }] },
    { agents: [{ agent: 'helper', limits: { rpm: -1 } }] },
    { models: 'x' }, { models: ['bad model/x'] }, { models: ['nomodel'] },
    { events: 'e' }, { actions: {} },
    { limits: { rpm: -1 } }, { limits: { rpm: 'ten' } }, { limits: { queueMax: NaN } },
    { ownAgentsMax: 21 }, { ownAgentsMax: -1 }, { ownAgentsMax: 1.5 }, { ownAgentsMax: '3' },
    { ownAgentGrants: { web: 'yes' } },
  ];
  for (const b of bad) {
    const r = shares.validateShare(b);
    assert.strictEqual(r.ok, false, JSON.stringify(b));
    assert.ok(r.error);
  }
  assert.strictEqual(shares.validateShare({ ownAgentsMax: 20 }).ok, true);
  assert.throws(() => { fresh(); shares.saveLink(LINK); shares.setShare(LINK.id, { ownAgentsMax: 99 }); });
});

test('atomic write: no temp file left, files mode 0600, folder 0700', () => {
  fresh();
  const sub = path.join(dir, 'inner', 'net');
  shares.setDirForTests(sub);
  setup();
  const names = fs.readdirSync(sub).sort();
  assert.deepStrictEqual(names, ['links.json', 'shares.json']);
  for (const n of names) assert.strictEqual(fs.statSync(path.join(sub, n)).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(sub).mode & 0o777, 0o700);
  shares.setShare(LINK.id, { agents: [] });
  assert.deepStrictEqual(fs.readdirSync(sub).sort(), ['links.json', 'shares.json']);
});

test('setDirForTests(null) resets to the default folder', () => {
  shares.setDirForTests(null);
  // the default folder is the install's data/net: checked by its path only (tests never read the real data/)
  assert.strictEqual(shares.linkFilesDir('link-a-0001'), path.join(__dirname, '..', 'data', 'net', 'links', 'link-a-0001', 'files'));
  fresh();
});

// ---- Maestro's rulings R5, R8, R11 ----
test('R8: a link state outside the six is refused; a new link starts as pairing; only active shares anything', () => {
  fresh();
  assert.throws(() => shares.saveLink({ ...LINK, state: 'pending' }), /state must be one of/);
  assert.throws(() => shares.saveLink({ ...LINK, state: 'Active' }), /state must be one of/);
  const { state, ...noState } = LINK; void state;
  assert.strictEqual(shares.saveLink(noState).state, 'pairing');
  shares.setShare(LINK.id, SHARE);
  for (const s of ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed']) {
    shares.saveLink({ ...LINK, state: s });
    assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null, s);
  }
  shares.saveLink(LINK);
  assert.ok(shares.shareFor(LINK.id, 'helper'));
});

test('R11: sharesOf(linkId).limits is always complete: defaults for what the share leaves unset', () => {
  fresh();
  setup(LINK, { agents: [{ agent: 'helper' }], limits: { rpm: 30 } });
  assert.deepStrictEqual(shares.sharesOf(LINK.id).limits, { rpm: 30, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25 });
  shares.setShare(LINK.id, { agents: [] });
  assert.deepStrictEqual(shares.sharesOf(LINK.id).limits, { ...shares.DEFAULT_LIMITS });
  // the defaults are filled at read: the stored file keeps only what was set
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'shares.json'), 'utf8')).shares[LINK.id].limits;
  assert.deepStrictEqual(stored, {});
});

test('R5: an agent on the Codex client is shared only with a serving model on another route, said in plain words', () => {
  fresh();
  AGENTS = [{ name: 'helper', display: 'Helper', model: 'codex-cli/gpt-6.2' }, { name: 'clerk', model: 'claude-sdk/claude-sonnet' }];
  shares.saveLink(LINK);
  const bad = shares.validateShare({ agents: [{ agent: 'helper' }] });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /^Helper runs on the ChatGPT \(Codex\) client, which cannot answer for another install\. Choose a model for this share/);
  assert.strictEqual(shares.validateShare({ agents: [{ agent: 'helper', model: 'codex/gpt-6.2' }] }).ok, false);
  assert.strictEqual(shares.validateShare({ agents: [{ agent: 'helper', model: 'openai/gpt-6.2' }] }).ok, true);
  assert.strictEqual(shares.validateShare({ agents: [{ agent: 'clerk' }] }).ok, true);
  assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'helper' }] }), /Codex/);
  // the agent moved to the Codex client after it was shared: nothing for it, the rest of the share stands
  shares.setShare(LINK.id, { agents: [{ agent: 'helper', model: 'anthropic/claude-sonnet' }, { agent: 'clerk' }] });
  AGENTS[1].model = 'codex-cli/gpt-6.2';
  assert.ok(shares.shareFor(LINK.id, 'helper'));
  assert.strictEqual(shares.shareFor(LINK.id, 'clerk'), null);
});

test('R13: a link keeps its kind; events and actions are only for a device or a station, said in plain words', () => {
  fresh();
  shares.saveLink(LINK);
  assert.throws(() => shares.saveLink({ ...LINK, kind: 'device' }), /keeps the kind it was paired as/);
  assert.throws(() => shares.saveLink({ ...LINK, id: 'link-b-0002', kind: 'robot' }), /kind must be one of/);
  assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'helper' }], events: ['door'] }), /^Error: Events and actions can be shared only with a device or a station, not with another install\.$/);
  assert.throws(() => shares.setShare(LINK.id, { agents: [], actions: ['move'] }), /only with a device or a station/);
  assert.strictEqual(shares.validateShare({ events: ['door'] }, { linkKind: 'install' }).ok, false);
  for (const kind of ['device', 'station']) {
    const id = `link-${kind}-01`;
    shares.saveLink({ ...LINK, id, kind });
    shares.setShare(id, { agents: [{ agent: 'helper' }], events: ['door'], actions: ['move'] });
    assert.deepStrictEqual(shares.sharesOf(id).events, ['door'], kind);
  }
  // a stored install share holding events (hand edit) shares nothing
  const file = path.join(dir, 'shares.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.shares[LINK.id] = { agents: [{ agent: 'helper' }], events: ['door'] };
  fs.writeFileSync(file, JSON.stringify(j));
  assert.strictEqual(shares.sharesOf(LINK.id), null);
  assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null);
});

test('review r1: a share names only agents that exist and may be shared; the Codex rule follows the serving model; a deleted agent leaves every share', () => {
  fresh();
  shares.saveLink(LINK);
  assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'later' }] }), /later cannot be shared: it does not exist/);
  AGENTS.push({ name: 'gw', model: 'anthropic/claude-sonnet' });
  assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'gw', model: 'codex-cli/gpt-6.2' }] }), /Codex\) client cannot answer for another install/);
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }, { agent: 'gw' }] });
  // a serving-model override to the Codex client written by hand is refused at use
  const file = path.join(dir, 'shares.json');
  const j = JSON.parse(fs.readFileSync(file, 'utf8')); j.shares[LINK.id].agents[1].model = 'codex/gpt-6.2'; fs.writeFileSync(file, JSON.stringify(j));
  assert.strictEqual(shares.shareFor(LINK.id, 'gw'), null);
  assert.strictEqual(shares.forgetAgent('helper'), true);
  assert.deepStrictEqual(shares.sharesOf(LINK.id).agents.map(a => a.agent), ['gw']);
  // a later agent of that name is not shared by the old decision
  assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null);
  // no shares file: nothing created
  fresh();
  assert.strictEqual(shares.forgetAgent('helper'), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'shares.json')), false);
});

test('review r1: sharesOf grants nothing for a link that is not active (own-agent limits and grants included), unless asked for any state', () => {
  fresh();
  setup(LINK, { agents: [{ agent: 'helper' }], ownAgentsMax: 3, ownAgentGrants: { web: true } });
  shares.saveLink({ ...LINK, state: 'paused' });
  assert.strictEqual(shares.sharesOf(LINK.id), null);
  assert.strictEqual(shares.sharesOf(LINK.id, { anyState: true }).ownAgentsMax, 3);
});
