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
// D's own removal steps register when lib/net/accounts.js loads; these unit tests use stand-in steps instead (no real accounts read)
require('../lib/net/accounts.js');
const removal = require('../lib/net/removal.js');
const STEP_LOG = [];
function standInSteps(failing = null) {
  removal.clearForTests();
  removal.setLogForTests(() => {});
  for (const name of ['first', 'link-share', 'last']) removal.onRemove(name, (id) => {
    if (failing === name) throw new Error(`${name} broke`);
    if (name === 'link-share') shares.dropShare(id);
    STEP_LOG.push(`${name}:${id}`);
  });
}
standInSteps();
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

test('unreadable shares.json: nothing shared, setShare throws, file unchanged', async () => {
  fresh();
  setup();
  const f = path.join(dir, 'shares.json');
  for (const bad of ['{ not json', '[]', '{"shares": []}', '{"other": 1}']) {
    fs.writeFileSync(f, bad);
    assert.strictEqual(shares.sharesOf('link-a-0001'), null);
    assert.strictEqual(shares.shareFor('link-a-0001', 'helper'), null);
    assert.throws(() => shares.setShare('link-a-0001', SHARE));
    // changed on purpose (ruling R17): removal marks the link removed and the step that drops the share fails, kept for the next start
    const r = await shares.removeLink('link-a-0001');
    assert.strictEqual(r.removed, true);
    assert.ok(r.failed.some((x) => x.step === 'link-share'));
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

test('saveLink validates and replaces by id; removeLink removes link and share', async () => {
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
  // changed on purpose (ruling R17): the record stays, state 'removed'; the share leaves through its removal step
  STEP_LOG.length = 0;
  assert.deepStrictEqual(await shares.removeLink('link-a-0001'), { removed: true, failed: [] });
  assert.strictEqual(shares.getLink('link-a-0001').state, 'removed');
  assert.deepStrictEqual(STEP_LOG, ['link-share:link-a-0001', 'first:link-a-0001', 'last:link-a-0001'], 'steps in the fixed order: a listed step (link-share) before the unlisted ones, those in registration order');
  assert.strictEqual(shares.sharesOf('link-a-0001'), null);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'shares.json'), 'utf8')), { shares: {} });
});

test('validateShare: normalizes a good share', () => {
  const r = shares.validateShare({
    agents: [
      { agent: ' helper ', level: 'work', knowledge: 'set', knowledgeSet: [' a ', 'a', 'b'], connectors: ['x'], model: 'prov/m-1', onBusy: 'reject', limits: { rpm: 5 } },   // changed on purpose (R19): unknown keys are refused, see the R19 test
      { agent: 'helper' },
      { agent: 'Bad Name' },
      { agent: 'clerk' },
    ],
    models: ['local/m-1'], events: ['e'], actions: ['a'], limits: { rpm: 10, fileMb: 0 }, ownAgentsMax: 3,
    ownAgentGrants: { web: true },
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
  const d = shares.validateShare({}).share;
  assert.deepStrictEqual(d, { agents: [], models: [], modelLimits: {}, workers: { allowed: false, models: [], maxAtOnce: 0 }, files: { send: false, receive: false }, events: [], actions: [], ownAgentsMax: 0, ownAgentGrants: { web: false, send: false }, limits: {} });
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

test('validateShare: knowledgeSet and connectors items are one line, 1..80 characters, at most 20', () => {
  const ok = (e) => shares.validateShare({ agents: [{ agent: 'helper', ...e }] });
  assert.strictEqual(ok({ knowledgeSet: ['a'.repeat(80)], connectors: ['b'] }).ok, true);
  assert.strictEqual(ok({ knowledgeSet: Array.from({ length: 20 }, (_, i) => `k${i}`) }).ok, true);
  for (const e of [
    { knowledgeSet: ['a\nb'] }, { knowledgeSet: ['a\r'] }, { knowledgeSet: ['a\u0007'] }, { knowledgeSet: ['a'.repeat(81)] },
    { knowledgeSet: Array.from({ length: 21 }, (_, i) => `k${i}`) },
    { connectors: ['x\ny'] }, { connectors: ['c'.repeat(81)] }, { connectors: Array.from({ length: 21 }, (_, i) => `c${i}`) },
  ]) {
    const r = ok(e);
    assert.strictEqual(r.ok, false, JSON.stringify(e).slice(0, 60));
    assert.match(r.error, /each item one line of at most 80 characters, at most 20 items\.$/);
  }
  assert.match(ok({ knowledgeSet: ['a\nb'] }).error, /^helper knowledgeSet: each item/);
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
  for (const s of ['pairing', 'paused', 'needs-confirm', 'flagged']) {   // 'removed' stays removed (R17): its own test
    shares.saveLink({ ...LINK, state: s });
    assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null, s);
  }
  shares.saveLink(LINK);
  assert.ok(shares.shareFor(LINK.id, 'helper'));
});

test('R22: a share may set runTtlMs (1 second to 2 hours); anything outside is refused; the default is 15 minutes', () => {
  fresh();
  setup(LINK, { agents: [{ agent: 'helper' }], limits: { runTtlMs: 30000 } });
  assert.strictEqual(shares.sharesOf(LINK.id).limits.runTtlMs, 30000);
  for (const bad of [0, 999, 2 * 60 * 60 * 1000 + 1, -5, '60000']) {
    assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'helper' }], limits: { runTtlMs: bad } }), /runTtlMs/, String(bad));
  }
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }] });
  assert.strictEqual(shares.sharesOf(LINK.id).limits.runTtlMs, 15 * 60 * 1000);
});

test('R11: sharesOf(linkId).limits is always complete: defaults for what the share leaves unset', () => {
  fresh();
  setup(LINK, { agents: [{ agent: 'helper' }], limits: { rpm: 30 } });
  assert.deepStrictEqual(shares.sharesOf(LINK.id).limits, { rpm: 30, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25, runTtlMs: 15 * 60 * 1000 });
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

test('R17: removal ends access first, durably; a failing step is kept and runs again at the next start; never skipped', async () => {
  fresh();
  setup();
  standInSteps('first');
  STEP_LOG.length = 0;
  const r = await shares.removeLink(LINK.id);
  assert.deepStrictEqual(r.failed.map((x) => x.step), ['first']);
  assert.strictEqual(shares.getLink(LINK.id).state, 'removed');
  assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null, 'access ended although a step failed');
  assert.deepStrictEqual(STEP_LOG, ['link-share:' + LINK.id, 'last:' + LINK.id], 'the other steps still ran');
  const pend = JSON.parse(fs.readFileSync(path.join(dir, 'removal-pending.json'), 'utf8')).pending;
  assert.deepStrictEqual(pend.map((p) => [p.linkId, p.step]), [[LINK.id, 'first']]);
  // the next start: the step works now and leaves the list
  standInSteps();
  STEP_LOG.length = 0;
  const again = await removal.retryPending((id) => shares.getLink(id));
  assert.deepStrictEqual([again.retried, again.failed.length], [1, 0]);
  assert.deepStrictEqual(STEP_LOG, ['first:' + LINK.id], 'only the step that had failed');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'removal-pending.json'), 'utf8')).pending, []);
  // a removed link stays removed (pairing again makes a new link), and its share is gone
  assert.throws(() => shares.saveLink({ ...LINK, state: 'active' }), /stays removed/);
  assert.strictEqual(shares.sharesOf(LINK.id, { anyState: true }), null);
  // an unknown link
  assert.deepStrictEqual(await shares.removeLink('link-none-01'), { removed: false, failed: [] });
});

test('R19: unknown keys are refused at every level, workers and files included, in plain words', () => {
  fresh();
  const bad = (share, re) => { const r = shares.validateShare(share, { checkAgents: false }); assert.strictEqual(r.ok, false, JSON.stringify(share)); assert.match(r.error, re); };
  bad({ agents: [], admin: true }, /^A share cannot hold "admin"\.$/);
  bad({ agents: [{ agent: 'helper', tools: ['shell'] }] }, /cannot hold "tools" for helper/);
  bad({ agents: [{ agent: 'helper', limits: { rpm: 1, burst: 9 } }] }, /cannot hold "burst" in helper limits/);
  bad({ limits: { rpm: 1, hours: 3 } }, /cannot hold "hours" in limits/);
  bad({ workers: { allowed: true, shell: true } }, /cannot hold "shell" in workers/);
  bad({ workers: { maxAtOnce: 9 } }, /maxAtOnce must be a whole number from 0 to 8/);
  bad({ workers: { allowed: 'yes' } }, /workers.allowed must be true or false/);
  bad({ files: { send: true, path: '/etc' } }, /cannot hold "path" in files/);
  bad({ files: { receive: 1 } }, /files.receive must be true or false/);
  bad({ ownAgentGrants: { web: true, admin: true } }, /cannot hold "admin" in ownAgentGrants/);
  const ok = shares.validateShare({ workers: { allowed: true, models: ['anthropic/claude-sonnet'], maxAtOnce: 2 }, files: { receive: true } }, { checkAgents: false });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.share.workers, { allowed: true, models: ['anthropic/claude-sonnet'], maxAtOnce: 2 });
  assert.deepStrictEqual(ok.share.files, { send: false, receive: true });
  assert.deepStrictEqual(shares.validateShare({}, { checkAgents: false }).share.workers, { allowed: false, models: [], maxAtOnce: 0 });
  // a stored share with an unknown key shares nothing (fail closed)
  shares.saveLink(LINK);
  fs.writeFileSync(path.join(dir, 'shares.json'), JSON.stringify({ shares: { [LINK.id]: { agents: [{ agent: 'helper' }], extra: 1 } } }));
  assert.strictEqual(shares.sharesOf(LINK.id), null);
  assert.strictEqual(shares.shareFor(LINK.id, 'helper'), null);
});

test('isShareableModel: local, Claude subscription, ChatGPT subscription and API-key models yes; codex/, linked and garbage no', () => {
  for (const id of ['claude-sdk/claude-opus-5-5', 'codex-cli/gpt-6.2-astra', 'anthropic/claude-x', 'openai/gpt-x', 'google/gemini-x', 'openrouter/vendor/m', 'perplexity/sonar', 'local/m-1', 'ninfer/m:7b', 'ollama/llama3:8b', 'lmstudio/some/model-1']) assert.strictEqual(shares.isShareableModel(id), true, id);
  for (const id of ['codex/gpt-x', 'codex/gpt-6.2-astra', 'linked/lk-abcdef/codex-cli/gpt-6.2-astra', 'linked/lk-abcdef/local/x', 'nothing', '', 'Local/m-1', 'omlx/m', 42, null, undefined]) assert.strictEqual(shares.isShareableModel(id), false, String(id));
});
test('models: any model this computer runs can be shared, ChatGPT subscription ones included (the box is checked where a share is applied); linked ones get the plain sentence', () => {
  for (const id of ['claude-sdk/claude-opus-5-5', 'codex-cli/gpt-6', 'anthropic/claude-x', 'openai/gpt-x', 'local/qwen3.8-27b', 'ninfer/m:7b', 'ollama/llama3:8b', 'lmstudio/some/model-1']) {
    assert.strictEqual(shares.validateShare({ models: [id] }, { checkAgents: false }).ok, true, id);
  }
  assert.strictEqual(typeof shares.CODEX_NOT_SHAREABLE, 'string', 'still exported');
  assert.match(shares.CODEX_BOX_MISSING, /Docker runs and the sealed box for them is built\. Nothing was shared\.$/);
  for (const id of ['linked/lk-abcdef/local/x', 'codex/gpt-x', 'omlx/m']) {
    const v = shares.validateShare({ models: [id] }, { checkAgents: false });
    assert.strictEqual(v.ok, false, id);
    assert.match(v.error, /only models this computer runs itself can be shared/);
  }
});
test('models: an uppercase provider or one of 42 or more characters is refused', () => {
  assert.strictEqual(shares.validateShare({ models: ['Local/m-1'] }, { checkAgents: false }).ok, false);
  assert.strictEqual(shares.validateShare({ models: [`${'a'.repeat(42)}/m-1`] }, { checkAgents: false }).ok, false);
  assert.strictEqual(shares.validateShare({ workers: { models: [`${'a'.repeat(42)}/m-1`] } }, { checkAgents: false }).ok, false);
  assert.strictEqual(shares.validateShare({ workers: { models: [`${'a'.repeat(41)}/m-1`] } }, { checkAgents: false }).ok, true);
});
test('modelLimits: an entry for a model that is not shared is dropped; bad values and keys are refused', () => {
  const ok = shares.validateShare({ models: ['local/a'], modelLimits: { 'local/a': { concurrent: 2 }, 'local/b': { concurrent: 3 } } }, { checkAgents: false });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.share.modelLimits, { 'local/a': { concurrent: 2 } });
  for (const bad of [{ concurrent: 0 }, { concurrent: 9 }, { concurrent: 1.5 }, { concurrent: '2' }, { tokensPerDay: 999 }, { tokensPerDay: 100000001 }, { rpm: 0 }, { rpm: 601 }, { rpm: 1.5 }, { rpm: '30' }, { queueMax: -1 }, { queueMax: 21 }, { queueMax: 2.5 }, { queueMax: '3' }, { bogus: 1 }]) {
    assert.strictEqual(shares.validateShare({ models: ['local/a'], modelLimits: { 'local/a': bad } }, { checkAgents: false }).ok, false, JSON.stringify(bad));
  }
  assert.strictEqual(shares.validateShare({ models: ['local/a'], modelLimits: [] }, { checkAgents: false }).ok, false);
  assert.deepStrictEqual(shares.validateShare({}, { checkAgents: false }).share.modelLimits, {});
});
test('modelLimitsFor: defaults 1 at a time, 2,000,000 tokens a day, 30 calls a minute, a queue of 3; stored values win', () => {
  const s = shares.validateShare({ models: ['local/a', 'local/b'], modelLimits: { 'local/a': { concurrent: 4 } } }, { checkAgents: false }).share;
  assert.deepStrictEqual(shares.modelLimitsFor(s, 'local/a'), { concurrent: 4, tokensPerDay: 2000000, rpm: 30, queueMax: 3 });
  assert.deepStrictEqual(shares.modelLimitsFor(s, 'local/b'), { concurrent: 1, tokensPerDay: 2000000, rpm: 30, queueMax: 3 });
  assert.deepStrictEqual(shares.modelLimitsFor(null, 'local/z'), { concurrent: 1, tokensPerDay: 2000000, rpm: 30, queueMax: 3 });
});
test('modelLimits rpm 1..600 and queueMax 0..20: stored when valid (the edges too), and the share limits stay apart', () => {
  const v = shares.validateShare({ models: ['local/a', 'local/b'], modelLimits: { 'local/a': { rpm: 600, queueMax: 0 }, 'local/b': { rpm: 1, queueMax: 20 } } }, { checkAgents: false });
  assert.strictEqual(v.ok, true, v.error);
  assert.deepStrictEqual(v.share.modelLimits, { 'local/a': { rpm: 600, queueMax: 0 }, 'local/b': { rpm: 1, queueMax: 20 } });
  assert.deepStrictEqual(shares.modelLimitsFor(v.share, 'local/a'), { concurrent: 1, tokensPerDay: 2000000, rpm: 600, queueMax: 0 });
  assert.strictEqual(shares.DEFAULT_LIMITS.rpm, 6, 'the share\'s own limits keep their defaults');
});
