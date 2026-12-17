'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const laMod = require('../lib/net/linked-agents');

const LINK_ID = 'link-aaaa';
const ROWS = [
  { slug: 'sam', card: { name: 'Sam', description: 'Does the books' } },
  { slug: 'ada', card: { name: 'Ada', description: '' } },
];

/** A fake shares module over a mutable links array (the test mutates links[i] in place). */
function makeShares(links) {
  return {
    getLink: (id) => links.find((l) => l.id === id) || null,
    listLinks: () => links.map((l) => ({ ...l })),
  };
}
/** A fake messenger: an EventEmitter with listRemote/remoteRoster stubs; emit 'link' and 'remote-roster' on it. */
function fakeMessenger(rowsByLink) {
  const ev = new EventEmitter();
  ev.listCalls = [];
  ev.listRemote = async (id) => {
    ev.listCalls.push(id);
    const rows = rowsByLink[id];
    if (!Array.isArray(rows)) throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
    return rows.map((r) => ({ ...r, card: { ...r.card } }));
  };
  ev.remoteRoster = async () => [];
  ev.setRows = (id, rows) => { rowsByLink[id] = rows; };
  return ev;
}
function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-agents-'));
  const dataFile = path.join(dir, 'net', 'linked-agents.json');
  const links = opts.links || [
    { id: LINK_ID, name: 'peer-a', kind: 'install', state: 'active' },
  ];
  const shares = makeShares(links);
  const settings = {};
  const la = laMod.createLinkedAgents({
    dataFile,
    shares,
    getSetting: (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d),
    now: () => 1234,
  });
  return { dir, dataFile, links, shares, settings, la };
}
const ALIAS_SAM = laMod.aliasOf(LINK_ID, 'sam');

test('aliasOf is stable, matches ln_<10 hex>, and is the first 10 hex of sha256(linkId + "/" + slug)', () => {
  const want = 'ln_' + crypto.createHash('sha256').update(LINK_ID + '/sam').digest('hex').slice(0, 10);
  assert.match(ALIAS_SAM, /^ln_[0-9a-f]{10}$/);
  assert.equal(ALIAS_SAM, want);
  assert.equal(laMod.aliasOf(LINK_ID, 'sam'), ALIAS_SAM, 'stable across calls and instances');
  assert.notEqual(laMod.aliasOf(LINK_ID, 'sam'), laMod.aliasOf(LINK_ID, 'ada'));
  assert.notEqual(laMod.aliasOf(LINK_ID, 'sam'), laMod.aliasOf('link-bbbb', 'sam'));
});

test('bind + refresh makes records with the exact record shape', async () => {
  const { la, dataFile } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  assert.equal(la.list().length, 0, 'no cards yet before a refresh');
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  const list = la.list();
  assert.equal(list.length, 2);
  const rec = la.get(ALIAS_SAM);
  assert.deepEqual(Object.keys(rec).sort(), ['blurb', 'category', 'display', 'icon', 'linked', 'model', 'modelStatus', 'name', 'owner', 'readOnly', 'sharedWith', 'type', 'virtual']);
  assert.equal(rec.name, ALIAS_SAM);
  assert.equal(rec.display, 'Sam');
  assert.equal(rec.blurb, 'Does the books');
  assert.equal(rec.icon, '🔗');
  assert.equal(rec.category, 'linked');
  assert.equal(rec.type, 'normal');
  assert.equal(rec.model, 'peer/peer-a', "'linked/' is the shared-model namespace");
  assert.equal(rec.modelStatus, 'ok');
  assert.equal(rec.owner, null);
  assert.deepEqual(rec.sharedWith, []);
  assert.equal(rec.virtual, 'linked');
  assert.equal(rec.readOnly, true);
  assert.deepEqual(rec.linked, { id: 'linked:link-aaaa/sam', linkId: LINK_ID, slug: 'sam', peer: 'peer-a', state: 'idle', level: null });   // an old card (no x_maestro): icon 🔗, level null
  const ada = la.get(laMod.aliasOf(LINK_ID, 'ada'));
  assert.equal(ada.display, 'Ada', 'card fields are used when the card has them');
  assert.equal(ada.blurb, '');
  // nothing is written to agents.json or anywhere else except the data file; a refresh only records the known aliases there
  const onFile = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.deepEqual(onFile.people, {});
  assert.deepEqual(onFile.contexts, {});
  assert.deepEqual([...onFile.known].sort(), [ALIAS_SAM, laMod.aliasOf(LINK_ID, 'ada')].sort());
  la.bind(null);
  assert.deepEqual(la.list(), [], 'bind(null) unbinds and empties the cache');
});

test("roster 'busy' makes the record busy; roster 'offline' makes it offline with modelStatus offline", async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  m.emit('remote-roster', { linkId: LINK_ID, agents: [{ slug: 'sam', state: 'busy' }, { slug: 'ada', state: 'offline' }], at: 2 });
  assert.equal(la.get(ALIAS_SAM).linked.state, 'busy');
  assert.equal(la.get(ALIAS_SAM).modelStatus, 'ok');
  assert.equal(la.get(laMod.aliasOf(LINK_ID, 'ada')).linked.state, 'offline');
  assert.equal(la.get(laMod.aliasOf(LINK_ID, 'ada')).modelStatus, 'offline');
});

test("a link phase that is not 'ready' (closed) keeps the cards but shows the agents offline", async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  m.emit('link', { linkId: LINK_ID, phase: 'closed', reason: 'conn_reset', at: 3 });
  const rec = la.get(ALIAS_SAM);
  assert.notEqual(rec, null, 'the card is kept');
  assert.equal(rec.linked.state, 'offline');
  assert.equal(rec.modelStatus, 'offline');
  // and a new roster does not revive a closed link
  m.emit('remote-roster', { linkId: LINK_ID, agents: [{ slug: 'sam', state: 'busy' }], at: 4 });
  assert.equal(la.get(ALIAS_SAM).linked.state, 'offline');
});

test("a paused link (shares state 'paused') keeps the cards offline; non-install and removed links make no records", async () => {
  const { la, links } = setup({
    links: [
      { id: 'link-bbbb', name: 'peer-b', kind: 'install', state: 'paused' },
      { id: 'link-cccc', name: 'device', kind: 'device', state: 'active' },
      { id: 'link-dddd', name: 'gone', kind: 'install', state: 'removed' },
    ],
  });
  const m = fakeMessenger({ 'link-bbbb': [{ slug: 'sam', card: { name: 'Sam', description: '' } }], 'link-cccc': ROWS });
  la.bind(m);
  await la.refresh();
  assert.equal(la.list().length, 1, 'only the paused install link makes records');
  const rec = la.get(laMod.aliasOf('link-bbbb', 'sam'));
  assert.equal(rec.linked.state, 'offline', 'paused -> offline, card kept');
  assert.equal(rec.linked.peer, 'peer-b');
  assert.deepEqual(m.listCalls, ['link-bbbb'], 'device links are never refreshed');
  // back to active with a ready phase: the same cards show idle
  links[0] = { ...links[0], state: 'active' };
  m.emit('link', { linkId: 'link-bbbb', phase: 'ready', at: 5 });
  await la.refresh();
  assert.equal(la.get(laMod.aliasOf('link-bbbb', 'sam')).linked.state, 'idle');
});

test('a removed link removes its records and onChange reports them as removed', async () => {
  const { la, links } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  const events = [];
  la.onChange((e) => { events.push(JSON.parse(JSON.stringify(e))); });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  assert.equal(la.list().length, 2);
  links[0] = { ...links[0], state: 'removed' };
  await la.refresh(LINK_ID);
  assert.deepEqual(la.list(), []);
  const last = events[events.length - 1];
  assert.deepEqual(last.added.map((r) => r.name), []);
  assert.deepEqual(last.removed.map((r) => r.name).sort(), [ALIAS_SAM, laMod.aliasOf(LINK_ID, 'ada')].sort());
  assert.equal(last.removed[0].linked.slug, last.removed[0].name === ALIAS_SAM ? 'sam' : 'ada');
});

test('a slug gone from the full roster patch removes its record; a new slug is reported as added', async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  const events = [];
  la.onChange((e) => events.push(e));
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  assert.deepEqual(events[0].added.map((r) => r.linked.slug).sort(), ['ada', 'sam'], 'the first refresh reported both as added');
  assert.deepEqual(events[0].removed, []);
  // the peer stopped sharing sam: the next full roster lists only ada
  m.emit('remote-roster', { linkId: LINK_ID, agents: [{ slug: 'ada', state: 'idle' }], at: 2 });
  const ev1 = events[events.length - 1];
  assert.deepEqual(ev1.removed.map((r) => r.linked.slug), ['sam']);
  assert.deepEqual(ev1.added.map((r) => r.linked.slug), []);
  assert.deepEqual(la.list().map((r) => r.linked.slug), ['ada']);
  // the peer now shares a new agent: it shows up as added
  m.setRows(LINK_ID, [{ slug: 'ada', card: { name: 'Ada', description: '' } }, { slug: 'new', card: { name: 'New', description: 'fresh' } }]);
  await la.refresh(LINK_ID);
  const ev2 = events[events.length - 1];
  assert.deepEqual(ev2.added.map((r) => r.linked.slug), ['new']);
  assert.deepEqual(ev2.removed.map((r) => r.linked.slug), []);
  const rec = la.get(laMod.aliasOf(LINK_ID, 'new'));
  assert.equal(rec.display, 'New');
  assert.equal(rec.linked.state, 'idle');
});

test('a display change on a card is reported through onChange as changed', async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  const events = [];
  la.onChange((e) => events.push(e));
  m.setRows(LINK_ID, ROWS.map((r) => ({ ...r, card: { ...r.card, name: r.slug === 'sam' ? 'Samuel' : r.card.name } })));
  await la.refresh(LINK_ID);
  const ev = events[events.length - 1];
  assert.deepEqual(ev.changed.map((r) => r.linked.slug), ['sam']);
  assert.equal(la.get(ALIAS_SAM).display, 'Samuel');
  assert.equal(la.get(ALIAS_SAM).name, ALIAS_SAM, 'the alias does not move when the peer renames the agent');
});

test('contexts and sharedWith persist in the data file across a fresh instance', async () => {
  const { la, dataFile, links, settings } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  la.setContext(ALIAS_SAM, 'main', 'ctx-abc123');
  la.setContext(ALIAS_SAM, 'person:owner', 'ctx-def456');
  assert.equal(la.contextFor(ALIAS_SAM, 'main'), 'ctx-abc123');
  assert.equal(la.contextFor(ALIAS_SAM, 'person:owner'), 'ctx-def456');
  assert.equal(la.contextFor(ALIAS_SAM, 'nobody'), null);
  assert.equal(la.contextFor('ln_ffffffffff', 'main'), null, 'a context of an unknown alias is none');
  la.setSharedWith(ALIAS_SAM, ['owner', 'sam', 'owner']);
  assert.deepEqual(la.sharedWith(ALIAS_SAM), ['owner', 'sam'], 'deduplicated');
  assert.deepEqual(la.get(ALIAS_SAM).sharedWith, ['owner', 'sam'], 'the record carries the current list');
  const onFile = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(onFile.v, 1);
  assert.deepEqual(onFile.people[ALIAS_SAM], ['owner', 'sam']);
  assert.deepEqual(onFile.contexts[ALIAS_SAM], { main: 'ctx-abc123', 'person:owner': 'ctx-def456' });

  // a fresh instance over the same data file and the same shares sees it all
  const la2 = laMod.createLinkedAgents({
    dataFile,
    shares: makeShares(links),
    getSetting: (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d),
    now: () => 1234,
  });
  assert.equal(la2.contextFor(ALIAS_SAM, 'main'), 'ctx-abc123');
  assert.deepEqual(la2.sharedWith(ALIAS_SAM), ['owner', 'sam']);   // sharedWith reads the file even before a record exists
  assert.equal(la2.get(ALIAS_SAM), null, 'no record yet (nothing bound on la2)');
  // clearing contexts (a chat was cleared) and an empty sharedWith leave no residue
  la2.clearContexts(ALIAS_SAM);
  assert.equal(la2.contextFor(ALIAS_SAM, 'main'), null);
  la2.setSharedWith(ALIAS_SAM, []);
  assert.deepEqual(la2.sharedWith(ALIAS_SAM), []);
  const onFile2 = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.ok(!Object.prototype.hasOwnProperty.call(onFile2.contexts, ALIAS_SAM));
  assert.ok(!Object.prototype.hasOwnProperty.call(onFile2.people, ALIAS_SAM));
});

test('setContext removes the entry when given an empty context', async () => {
  const { la, dataFile } = setup();
  la.setContext(ALIAS_SAM, 'main', 'ctx-1');
  assert.equal(la.contextFor(ALIAS_SAM, 'main'), 'ctx-1');
  la.setContext(ALIAS_SAM, 'main', '');
  assert.equal(la.contextFor(ALIAS_SAM, 'main'), null);
  la.setContext('not-an-alias', 'main', 'ctx-x');   // a caller name or alias that is not a linked agent is not refused; the entry is simply inert
  assert.equal(la.contextFor('not-an-alias', 'main'), 'ctx-x');
  assert.ok(fs.existsSync(dataFile), 'written on demand');
});

test('mayAsk/setMayAsk persist in the data file and ignore hub settings', async () => {
  const { la, settings, dataFile } = setup();
  assert.equal(la.mayAsk('main'), false);
  assert.deepEqual(la.mayAskList(), []);
  settings.net = { mayAskLinked: ['x'] };   // an updateSettings({net:{mayAskLinked:['x']}}) must not allow anything
  assert.equal(la.mayAsk('x'), false, 'settings are not read');
  la.setMayAsk('main', true); la.setMayAsk('main', true); la.setMayAsk('medical', true);
  assert.deepEqual(la.mayAskList(), ['main', 'medical']);
  assert.equal(la.mayAsk('main'), true);
  assert.equal(la.mayAsk('legal'), false);
  la.configure({ dataFile });   // reload from disk
  assert.deepEqual(la.mayAskList(), ['main', 'medical'], 'persisted');
  la.setMayAsk('main', false);
  assert.equal(la.mayAsk('main'), false);
  la.configure({ dataFile });
  assert.deepEqual(la.mayAskList(), ['medical']);
});

test('isNew / wasKnown: a restart does not make known aliases new; a stop is reported once as wasKnown; sharing again is new', async () => {
  const { la, dataFile, links } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  const seen = [];
  la.onChange((c) => seen.push(c));
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  const adds = seen.flatMap((c) => c.added);
  assert.equal(adds.length, 2);
  assert.ok(adds.every((r) => r.isNew === true), 'first sight is new');
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).known.sort(), [ALIAS_SAM, laMod.aliasOf(LINK_ID, 'ada')].sort());
  // a restart: a fresh instance over the same data file sees the same agents again, none of them new
  const la2 = laMod.createLinkedAgents({ dataFile, shares: makeShares(links), getSetting: () => null, now: () => 1 });
  const seen2 = [];
  la2.onChange((c) => seen2.push(c));
  const m2 = fakeMessenger({ [LINK_ID]: ROWS });
  la2.bind(m2);
  m2.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la2.refresh(LINK_ID);
  const adds2 = seen2.flatMap((c) => c.added);
  assert.equal(adds2.length, 2);
  assert.ok(adds2.every((r) => r.isNew === false), 'known after a restart');
  // the peer stops sharing sam: removed with wasKnown, and forgotten; sharing it again is new
  m2.setRows(LINK_ID, [ROWS[1]]);
  m2.emit('remote-roster', { linkId: LINK_ID, agents: [{ slug: 'ada', state: 'idle' }] });
  await la2.refresh(LINK_ID);
  const gone = seen2.flatMap((c) => c.removed);
  assert.equal(gone.length, 1);
  assert.equal(gone[0].name, ALIAS_SAM);
  assert.equal(gone[0].wasKnown, true);
  assert.ok(!JSON.parse(fs.readFileSync(dataFile, 'utf8')).known.includes(ALIAS_SAM));
  m2.setRows(LINK_ID, ROWS);
  m2.emit('remote-roster', { linkId: LINK_ID, agents: [{ slug: 'ada', state: 'idle' }, { slug: 'sam', state: 'idle' }] });
  await la2.refresh(LINK_ID);
  const again = seen2.flatMap((c) => c.added).filter((r) => r.name === ALIAS_SAM);
  assert.equal(again.length, 2);
  assert.equal(again[1].isNew, true, 'shared again after stopping = new');
});

test('an unreadable data file reads as empty and never throws (fresh instance and re-configure)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-agents-'));
  const bad = path.join(dir, 'linked-agents.json');
  fs.writeFileSync(bad, '{ not json');
  let la;
  assert.doesNotThrow(() => { la = laMod.createLinkedAgents({ dataFile: bad, shares: makeShares([]), getSetting: () => null, now: () => 1 }); });
  assert.deepEqual(la.list(), []);
  assert.deepEqual(la.sharedWith(ALIAS_SAM), []);
  assert.equal(la.contextFor(ALIAS_SAM, 'main'), null);
  assert.equal(la.isLinked(ALIAS_SAM), false);
  assert.doesNotThrow(() => la.configure({ dataFile: bad }));
  assert.deepEqual(la.sharedWith(ALIAS_SAM), []);
  // a real write over the garbage file restores a valid shape
  la.setSharedWith(ALIAS_SAM, ['owner']);
  const onFile = JSON.parse(fs.readFileSync(bad, 'utf8'));
  assert.equal(onFile.v, 1);
  assert.deepEqual(onFile.people[ALIAS_SAM], ['owner']);
});

test('a missing data file reads as empty and the file is created only on a write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-agents-'));
  const f = path.join(dir, 'deep', 'net', 'linked-agents.json');
  const la = laMod.createLinkedAgents({ dataFile: f, shares: makeShares([]), getSetting: () => null, now: () => 1 });
  assert.deepEqual(la.list(), []);
  assert.ok(!fs.existsSync(f), 'not created on load');
  la.setContext(ALIAS_SAM, 'main', 'ctx-9');
  const onFile = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(onFile.contexts[ALIAS_SAM], { main: 'ctx-9' });
});

test('isLinked is true only for a cached ln_ alias; false for unknown names, unknown ln_ names and non-ln_ names', async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  assert.equal(la.isLinked(ALIAS_SAM), true);
  assert.equal(la.isLinked(laMod.aliasOf(LINK_ID, 'ada')), true);
  assert.equal(la.isLinked('ln_ffffffffff'), false, 'ln_ but not in the cache');
  assert.equal(la.isLinked('main'), false, 'not ln_ at all');
  assert.equal(la.isLinked(''), false);
  assert.equal(la.get('main'), null);
  assert.equal(la.get(ALIAS_SAM).name, ALIAS_SAM, 'get returns the cached record');
  assert.equal(la.get('ln_ffffffffff'), null);
});

test('an unreachable listRemote keeps the last cards; a ready event refreshes the cards', async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: ROWS });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  assert.equal(la.list().length, 2);
  // the link drops; a refresh fails to reach it
  m.setRows(LINK_ID, null);
  m.emit('link', { linkId: LINK_ID, phase: 'closed', at: 2 });
  await la.refresh(LINK_ID);
  assert.equal(la.list().length, 2, 'the cards are kept');
  assert.equal(la.get(ALIAS_SAM).linked.state, 'offline');
  // it comes back, still sharing sam only: sam is offline->idle, ada is gone
  m.setRows(LINK_ID, [{ slug: 'sam', card: { name: 'Sam', description: 'Does the books' } }]);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 3 });
  await la.refresh(LINK_ID);   // the ready handler's own refresh ran first; this is deterministic
  const list = la.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].linked.slug, 'sam');
  assert.equal(list[0].linked.state, 'idle');
});

test('the singleton is a createLinkedAgents() instance and exposes the factory', () => {
  assert.equal(typeof laMod.createLinkedAgents, 'function');
  assert.equal(typeof laMod.list, 'function');
  assert.equal(typeof laMod.configure, 'function');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-agents-singleton-'));
  laMod.configure({ dataFile: path.join(dir, 'linked-agents.json'), shares: makeShares([]), isOn: () => true, getSetting: () => null });   // nothing reaches data/
  assert.equal(laMod.list().length, 0, 'fresh singleton: nothing bound, no records');
  assert.equal(laMod.isLinked('ln_0000000000'), false);
});

test('a card with x_maestro gives the record its icon and level; an invalid one falls back', async () => {
  const { la } = setup();
  const m = fakeMessenger({ [LINK_ID]: [
    { slug: 'sam', card: { name: 'Sam', description: 'd', icon: '🦊', level: 'look' } },
    { slug: 'ada', card: { name: 'Ada', description: '', icon: '', level: 'root' } },
  ] });
  la.bind(m);
  m.emit('link', { linkId: LINK_ID, phase: 'ready', at: 1 });
  await la.refresh(LINK_ID);
  const sam = la.get(ALIAS_SAM);
  assert.equal(sam.icon, '🦊');
  assert.equal(sam.linked.level, 'look');
  const ada = la.get(laMod.aliasOf(LINK_ID, 'ada'));
  assert.equal(ada.icon, '🔗');
  assert.equal(ada.linked.level, null);
});

test('the data file is read lazily (not at creation) and never while the net is off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-agents-lazy-'));
  const dataFile = path.join(dir, 'linked-agents.json');
  fs.writeFileSync(dataFile, JSON.stringify({ v: 1, people: { ln_x: ['sam'] } }));
  const realRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (f, ...a) { if (f === dataFile) reads++; return realRead.call(this, f, ...a); };
  try {
    let on = false;
    const la = laMod.createLinkedAgents({ dataFile, shares: makeShares([]), isOn: () => on, getSetting: () => null });
    assert.equal(reads, 0, 'nothing read at creation');
    assert.deepEqual(la.list(), []);
    assert.equal(reads, 0, 'off: list() reads nothing');
    on = true;
    assert.deepEqual(la.sharedWith('ln_x'), ['sam']);
    assert.equal(reads, 1, 'read on first use');
  } finally { fs.readFileSync = realRead; }
});

test('review r2 #3: the data file is written with writeFileSync (every byte), never a bare writeSync; a failing write is save_failed with memory unchanged', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'net', 'linked-agents.js'), 'utf8');
  assert.ok(!/fs\.writeSync\(/.test(src), 'no bare writeSync remains');
  assert.ok(/fs\.writeFileSync\(fd,/.test(src));
  const { la } = setup();
  la.setSharedWith(ALIAS_SAM, ['u1']);
  const real = fs.writeFileSync;
  fs.writeFileSync = function (f, ...a) { if (typeof f === 'number') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return real.call(this, f, ...a); };
  try {
    assert.throws(() => la.setSharedWith(ALIAS_SAM, ['u1', 'u2']), { code: 'save_failed' });
  } finally { fs.writeFileSync = real; }
  assert.deepEqual(la.sharedWith(ALIAS_SAM), ['u1'], 'memory kept the old list');
  la.setSharedWith(ALIAS_SAM, ['u1', 'u2']);   // and the write works again
  assert.deepEqual(la.sharedWith(ALIAS_SAM), ['u1', 'u2']);
});

test('a permission change that cannot be written throws save_failed and leaves memory unchanged', () => {
  const { la, dataFile } = setup();
  la.setSharedWith(ALIAS_SAM, ['u1']);
  la.setMayAsk('owner_lead', true);
  fs.rmSync(dataFile, { force: true });
  fs.mkdirSync(dataFile, { recursive: true });   // a directory where the file goes: the rename fails
  assert.throws(() => la.setSharedWith(ALIAS_SAM, ['u1', 'u2']), { code: 'save_failed' });
  assert.deepEqual(la.sharedWith(ALIAS_SAM), ['u1'], 'memory kept the old list');
  assert.throws(() => la.setMayAsk('owner_lead', false), { code: 'save_failed' });
  assert.equal(la.mayAsk('owner_lead'), true);
  assert.throws(() => la.setMayAsk('other', true), { code: 'save_failed' });
  assert.equal(la.mayAsk('other'), false);
  assert.throws(() => la.clearContexts(ALIAS_SAM), { code: 'save_failed' });
  assert.doesNotThrow(() => la.setContext(ALIAS_SAM, 'person:x', 'ctx1'), 'a context write stays best effort');
  assert.equal(la.contextFor(ALIAS_SAM, 'person:x'), 'ctx1');
});
