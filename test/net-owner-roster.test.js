'use strict';
// Part D: the OWNING side of MyMaestroNet — (a) the shared roster reports a shared agent's
// busy/idle state (a turn running on this install) instead of always idle, and (b) a 'look'
// share is served as level 'look' (its own tools), not forced to 'answer'.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const rules = require('../lib/net/rules');
const { createServe } = require('../lib/net/msg/serve');
const { createNet } = require('../lib/net/index');

const AGENTS = path.join(__dirname, '..', 'lib', 'agents.js');
const SETTINGS = path.join(__dirname, '..', 'lib', 'settings.js');

// Stub lib/agents so the roster's lookupAgent reads a fake agent list (never the real data/agents.json).
function stubAgents(list, cleanup) {
  const had = require.cache[AGENTS];
  require.cache[AGENTS] = { id: AGENTS, filename: AGENTS, loaded: true, exports: { getAgentsSync: () => list } };
  cleanup.push(() => { if (had) require.cache[AGENTS] = had; else delete require.cache[AGENTS]; });
}

// Stub lib/settings so rules.notShareable's keepOnBox reads a list (not fail-closed): the agents stay shareable.
function stubSettings(cleanup) {
  const had = require.cache[SETTINGS];
  require.cache[SETTINGS] = { id: SETTINGS, filename: SETTINGS, loaded: true, exports: { getSetting: (k, d) => (k === 'autoClassifier' ? { keepOnBox: [] } : d) } };
  cleanup.push(() => { if (had) require.cache[SETTINGS] = had; else delete require.cache[SETTINGS]; });
}

// A minimal shares object the roster's visibleRoster needs.
function fakeShares(agents, levels = {}) {
  return {
    sharesOf: () => ({ agents: agents.map((agent) => ({ agent })) }),
    shareFor: (linkId, a) => (agents.includes(a) ? { agent: a, level: levels[a] || 'answer', id: 'sh1' } : null),
    getLink: () => ({ id: 'lnk', state: 'active', userId: 'owner' }),
  };
}

test('roster: a shared agent is busy while a turn runs on it, idle otherwise (injected busy source)', () => {
  const cleanup = [];
  const list = [{ name: 'owner' }, { name: 'sam' }];
  stubAgents(list, cleanup);
  stubSettings(cleanup);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-owner-roster-'));
  const n = createNet({
    dataDir: dir, isOn: () => false, getSettings: () => ({}),
    links: { on: () => {}, removeListener: () => {}, list: () => [] },
    shares: fakeShares(['owner', 'sam'], { owner: 'answer', sam: 'look' }),
  });
  const busy = { owner: true, sam: false };
  const busySrc = (name) => busy[name] === true;
  // owner is busy, sam idle
  let r = n.__roster('lnk', busySrc);
  assert.deepStrictEqual(r, [{ slug: 'owner', state: 'busy' }, { slug: 'sam', state: 'idle' }], 'owner busy, sam idle');
  // the busy source flips: owner frees up
  busy.owner = false;
  r = n.__roster('lnk', busySrc);
  assert.deepStrictEqual(r, [{ slug: 'owner', state: 'idle' }, { slug: 'sam', state: 'idle' }], 'both idle after the turn ends');
  // a busy source that throws reads as idle (fail safe: the roster still lists the agent)
  const r2 = n.__roster('lnk', () => { throw new Error('registry gone'); });
  assert.deepStrictEqual(r2, [{ slug: 'owner', state: 'idle' }, { slug: 'sam', state: 'idle' }]);
  for (const f of cleanup) f();
});

test('busyStateOf: busy for a busy agent, idle otherwise; a throw reads idle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-owner-roster-b-'));
  const n = createNet({ dataDir: dir, isOn: () => false, getSettings: () => ({}), links: { on: () => {}, removeListener: () => {}, list: () => [] } });
  assert.strictEqual(n.__busyStateOf('owner', () => true), 'busy');
  assert.strictEqual(n.__busyStateOf('owner', () => false), 'idle');
  assert.strictEqual(n.__busyStateOf('owner', () => { throw new Error('no registry'); }), 'idle');
});

// ── (b) a 'look' share is served at level 'look', not forced to 'answer' ──
const LINK = 'link-one';
const MID = 'a'.repeat(32);
function make(level) {
  const st = {
    link: { id: LINK, state: 'active', userId: 'u1' },
    shared: new Set(['alpha', 'beta']),
    notShareable: new Set(),
    level,
    started: [],
  };
  const shares = {
    getLink: (id) => (id === LINK ? st.link : null),
    shareFor: (id, a) => (st.shared.has(a) && st.link.state === 'active' ? { agent: a, level: st.level, id: 'sh1' } : null),
    sharesOf: () => ({ agents: [...st.shared].map((agent) => ({ agent })) }),
  };
  const fakeRules = Object.assign({}, rules, { notShareable: (a) => (st.notShareable.has(a.name) ? 'no' : '') });
  const tasks = { async start(o) { st.started.push(o); return { taskId: 'tk_' + '0'.repeat(24), state: 'working' }; } };
  const journal = { putRoute: () => {}, get: () => ({ generation: 1 }), bumpGeneration: () => {}, getRoute: () => null, putContext: () => {}, hasContext: () => false };
  const getAgent = (name) => ({ name, displayName: name.toUpperCase(), blurb: 'about ' + name, model: 'm', owner: 'x', folders: ['/x'] });
  const serve = createServe({ linkId: LINK, kind: 'install', shares, rules: fakeRules, tasks, journal, getAgent, bootId: 'boot1' });
  return { st, serve };
}
const send = (md = {}) => ({
  message: { messageId: MID, role: 'ROLE_USER', parts: [{ text: 'hi' }] },
  metadata: Object.assign({ agent: 'alpha', caller: 'bob' }, md),
});

test('sendMessage: a look share is served at level look; answer stays answer; work is served at level work', async () => {
  // a look share passes level 'look' through (its tools link_read/link_grep/link_glob)
  const look = make('look');
  const rl = await look.serve.sendMessage(send(), { generation: 1 });
  assert.strictEqual(look.st.started[0].net.level, 'look', 'a look share is served as look');
  assert.deepStrictEqual(rules.allowedTools('look'), ['link_read', 'link_grep', 'link_glob'], 'look tools wired');
  // an answer share is unchanged
  const ans = make('answer');
  await ans.serve.sendMessage(send(), { generation: 1 });
  assert.strictEqual(ans.st.started[0].net.level, 'answer', 'answer stays answer');
  // a work share is served now (this branch offers 'work'): it reaches the task layer at level 'work' (was: refused -> denied)
  const work = make('work');
  const rw = await work.serve.sendMessage(send(), { generation: 1 });
  assert.ok(rw.result && rw.result.task, 'work is served');
  assert.strictEqual(work.st.started.length, 1);
  assert.strictEqual(work.st.started[0].net.level, 'work', 'a work share is served as work');
});

// ── noteAgentActivity: at most one roster refresh per second, turn events only ──
test('noteAgentActivity: refreshes active links at most once per second (trailing); other events ignored', async () => {
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-owner-roster-c-'));
  fs.writeFileSync(path.join(dir, '.auth-key'), 'a'.repeat(64), { mode: 0o600 });
  const refreshed = [];
  const fakeMsg = { start() {}, stop() {}, onLinkChanged() {}, activate() {}, refreshRoster: (id) => refreshed.push(id) };
  const links = new EventEmitter();
  links.list = () => [{ id: 'l1', state: 'active' }, { id: 'l2', state: 'paused' }, { id: 'l3', state: 'active' }];
  links.get = () => null;
  const n = createNet({
    dataDir: dir, links, isOn: () => true, getSettings: () => ({}), tasks: {}, deliver: async () => 'x',
    createMessenger: () => fakeMsg, linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async () => {} },
    shares: { onChange: () => () => {} },
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    n.noteAgentActivity({ type: 'turn_start' });   // before the messenger exists: nothing
    assert.deepStrictEqual(refreshed, []);
    await n.applySettings();
    assert.strictEqual(n.messenger(), fakeMsg);
    refreshed.length = 0;
    n.noteAgentActivity({ type: 'agent_message' });
    n.noteAgentActivity(null);
    assert.deepStrictEqual(refreshed, [], 'other event types ignored');
    n.noteAgentActivity({ type: 'turn_start' });
    assert.deepStrictEqual(refreshed, ['l1', 'l3'], 'only active links, at once');
    n.noteAgentActivity({ type: 'turn_end' });
    n.noteAgentActivity({ type: 'turn_end' });
    assert.strictEqual(refreshed.length, 2, 'a burst inside the second does not refresh again');
    await sleep(1150);
    assert.deepStrictEqual(refreshed, ['l1', 'l3', 'l1', 'l3'], 'one trailing refresh when the window closes');
  } finally { await n.stop(); }
});
