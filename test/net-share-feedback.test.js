'use strict';
// Share feedback: the Links screen re-reads on an own share change, the card gets its result (onDone) and an Undo, and the other
// side's roster changes are told once (links_changed 'peer_shared' + one admin push), with the roster shown on the link view.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const settingsPath = require.resolve('../lib/settings.js');
require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: { getSetting: (k, d) => d } };

const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const shares = lib('shares.js');
lib('accounts.js');
const removal = lib('removal.js');
const st = lib('share-tool.js');
const routes = lib('links-routes.js');
const { createNet } = lib('index.js');

shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }]);
const LABELS = { helper: 'Helper', scout: 'Scout' };
const label = (n) => LABELS[n] || n;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'net-share-feedback-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); shares.setDirForTests(null); st.setLogDirForTests(null); });
let counter = 0;
const newDir = () => { const d = path.join(root, `d${++counter}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); return d; };

// ---- the tool: onDone and Undo ----
const LINK = { id: 'lake-house-01', name: 'Lake house', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
let now = 1000000;
function fresh(share = {}) {
  const dir = newDir();
  shares.setDirForTests(dir); st.setLogDirForTests(null);
  removal.clearForTests(); removal.setLogForTests(() => {});
  now = 1000000;
  shares.saveLink(LINK); shares.setShare(LINK.id, share);
  return dir;
}
function toolAndCtx(answer = 'Confirm') {
  const done = [];
  const tool = st.createShareTool({ now: () => now, notify: () => {}, agentLabel: label });
  const ctx = { agentName: 'lead', personKey: 'owner-1', stillOffered: () => true, ask: async () => answer, requestId: () => 'req-1', onDone: (r) => done.push(r) };
  return { tool, ctx, done };
}
const logOf = (dir) => fs.readFileSync(path.join(dir, 'share-changes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('onDone: once, with the text for one agent, and an undo id', async () => {
  const dir = fresh();
  const { tool, ctx, done } = toolAndCtx();
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctx);
  assert.strictEqual(done.length, 1);
  assert.strictEqual(done[0].text, 'Shared: Helper with Lake house, answer questions only');
  assert.strictEqual(done[0].requestId, 'req-1');
  assert.strictEqual(done[0].linkId, LINK.id);
  assert.strictEqual(done[0].undoId, logOf(dir)[0].id);
});

test('onDone: a second share has its own text; no request id when none given; a decline publishes nothing', async () => {
  fresh();
  const a = toolAndCtx();
  a.tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, a.ctx);   // (card id differs per call; one agent here)
  await new Promise((r) => setImmediate(r));
  const done = [];
  const tool = st.createShareTool({ now: () => now, notify: () => {}, agentLabel: label });
  // the two-agent text, through the tool's own words: drive it with a share that adds scout beside helper
  const ctx = { agentName: 'lead', personKey: 'p', stillOffered: () => true, ask: async () => 'Confirm', onDone: (r) => done.push(r) };
  shares.setShare(LINK.id, {});
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctx);
  await tool.run({ action: 'propose', link: LINK.id, agent: 'scout' }, ctx);
  assert.strictEqual(done.length, 2);
  assert.strictEqual(done[1].text, 'Shared: Scout with Lake house, answer questions only');
  assert.strictEqual(done[1].requestId, null, 'no request id when the caller gives none');
  const d2 = [];
  const decl = { ...ctx, ask: async () => 'Leave as is', onDone: (r) => d2.push(r) };
  shares.setShare(LINK.id, {});
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, decl);
  assert.deepStrictEqual(d2, []);
});

test('onDone: a widening reads with the new level words', async () => {
  fresh();
  const done = [];
  const tool = st.createShareTool({ now: () => now, notify: () => {}, agentLabel: label });
  // a propose adds one agent per call; the text builder is checked through a share that changes two entries together
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }] });
  const ctx = { agentName: 'lead', personKey: 'p', stillOffered: () => true, ask: async () => 'Confirm', onDone: (r) => done.push(r) };
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'look' }, ctx);   // a widening of helper alone
  assert.strictEqual(done.length, 1);
  assert.match(done[0].text, /^Shared: Helper with Lake house, answer questions and look things up/);
});

test('undo of a propose restores the share before, and is refused when it would widen', async () => {
  const dir = fresh();
  const { tool, ctx, done } = toolAndCtx();
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctx);
  assert.ok(shares.sharesOf(LINK.id, { anyState: true }).agents.some((a) => a.agent === 'helper'));
  const id = done[0].undoId;
  const entry = logOf(dir).find((e) => e.id === id);
  assert.ok(entry.undoUntil, 'the propose entry is undoable');
  const r = await tool.undo(id, { person: 'owner-1' });
  assert.strictEqual(r.ok, true, r.text);
  assert.deepStrictEqual((shares.sharesOf(LINK.id, { anyState: true }) || { agents: [] }).agents, []);
  assert.strictEqual((await tool.undo(id)).ok, false, 'only once');
  // widening refusal: the entry's "before" is wider than what is shared now (a damaged log) -> refused
  fresh();
  const t2 = toolAndCtx();
  await t2.tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, t2.ctx);
  const file = path.join(shares.netDir(), 'share-changes.jsonl');
  const e = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  e.before = { ...e.after, agents: [{ ...e.after.agents[0], level: 'look' }] };
  fs.writeFileSync(file, `${JSON.stringify(e)}\n`);
  const bad = await t2.tool.undo(e.id, { steppedUp: true });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.text, /cannot be undone/);
});

test('canUndo refuses (and the listing says no) when the earlier share holds an agent that is no longer shareable', async () => {
  const dir = fresh({ agents: [{ agent: 'helper' }, { agent: 'scout' }] });
  const { tool, ctx } = toolAndCtx();
  // a narrow drops scout: the entry's "before" still holds it
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctx);
  const id = logOf(dir).find((e) => e.action === 'narrow').id;
  // scout is now kept to itself: validateShare refuses any share that brings it back
  shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout', isolated: true }]);
  try {
    const cu = tool.canUndo(id);
    assert.strictEqual(cu.ok, false);
    assert.match(cu.text, /^It cannot be undone: scout cannot be shared/);
    const row = tool.annotate(logOf(dir)).find((x) => x.id === id);
    assert.strictEqual(row.canUndo, false, 'the listing must not offer the undo');
    const r = await tool.undo(id);
    assert.strictEqual(r.ok, false);
    assert.match(r.text, /^It cannot be undone: scout cannot be shared/);
  } finally {
    shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }]);
  }
});

// ---- the net core: links_changed, the roster diff ----
const LISTEN = { net: { enabled: true, listen: ['127.0.0.1:0'] } };
function fakeLinks(initial) {
  const m = new Map(initial.map((l) => [l.id, { ...l }]));
  return { get: (id) => (m.has(id) ? { ...m.get(id) } : null), list: () => [...m.values()].map((r) => ({ ...r })), update(id, p) { Object.assign(m.get(id), p); return { ...m.get(id) }; }, create: (o) => o, remove: (id) => m.delete(id), on() {}, off() {} };
}
async function rosterWorld(extra = {}) {
  const dir = newDir();
  const messenger = Object.assign(new EventEmitter(), { start() {}, stop() {}, activate() {}, onLinkChanged() {}, refreshRoster() {}, remoteRoster: () => [] });
  const events = []; const pushes = [];
  let onShare = null;
  const links = fakeLinks([{ id: 'lk-peer0001', name: 'Peer', kind: 'install', role: 'dialer', state: 'active', peerName: 'Anna\u0007 Maestro' }]);
  const n = createNet({
    dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, tasks: { init() {} }, createMessenger: () => messenger,
    linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async () => ({}) },
    shares: { onChange: (fn) => { onShare = fn; return () => {}; } },
    publishEvent: (t, d) => events.push({ t, d }), pushNotice: (x) => pushes.push(x), ...extra,
  });
  await n.start();
  return { n, dir, messenger, events, pushes, links, onShare: () => onShare, roster: (agents, linkId = 'lk-peer0001', cleared) => messenger.emit('remote-roster', { linkId, agents, at: 1, ...(cleared === undefined ? {} : { cleared }) }) };
}
const A = (...slugs) => slugs.map((slug) => ({ slug, state: 'idle' }));

test('an own share change tells the pages: links_changed {kind: changed, linkId}', async () => {
  const w = await rosterWorld();
  w.onShare()('lk-peer0001', { narrowed: false });
  assert.deepStrictEqual(w.events.filter((e) => e.d.kind === 'changed').map((e) => e.d), [{ kind: 'changed', linkId: 'lk-peer0001' }]);
  await w.n.stop();
});

test('roster diff: the first roster announces added; the same again says nothing; a removal from a non-empty list says removed; an empty roster says nothing and keeps the list', async () => {
  const w = await rosterWorld();
  w.roster(A('helper', 'scout'));
  const ev = () => w.events.filter((e) => e.d.kind === 'peer_shared').map((e) => e.d);
  assert.deepStrictEqual(ev(), [{ kind: 'peer_shared', linkId: 'lk-peer0001', peerName: 'Anna Maestro', added: ['helper', 'scout'], removed: [] }]);
  assert.strictEqual(w.pushes.length, 1);
  assert.strictEqual(w.pushes[0].body, 'Anna Maestro shared helper and scout with you: answer questions only. You can talk to it under Linked in your agent list.');
  assert.strictEqual(w.pushes[0].url, '/links#lk-peer0001');
  w.roster(A('helper', 'scout'));
  assert.strictEqual(ev().length, 1, 'the same roster again announces nothing');
  w.roster([], 'lk-peer0001', true);
  assert.strictEqual(ev().length, 1, 'a cleared roster (closed connection) announces nothing');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(w.dir, 'net', 'roster-seen.json'), 'utf8')), { 'lk-peer0001': ['helper', 'scout'] }, 'and keeps the stored list');
  w.roster(A('helper'));
  assert.deepStrictEqual(ev()[1], { kind: 'peer_shared', linkId: 'lk-peer0001', peerName: 'Anna Maestro', added: [], removed: ['scout'] });
  assert.strictEqual(w.pushes[1].body, 'Anna Maestro stopped sharing scout with you.');
  w.roster(A('helper', 'zed', 'yan'));
  assert.strictEqual(w.pushes[2].body, 'Anna Maestro shared zed and yan with you: answer questions only. You can talk to it under Linked in your agent list.');
  await w.n.stop();
});

test('roster names are cleaned and capped; an unknown or inactive link is ignored; no peer name reads "The other Maestro"', async () => {
  const w = await rosterWorld();
  w.roster([{ slug: 'a', display: `Bad\u0001Name${'x'.repeat(200)}`, state: 'idle' }]);
  const d = w.events.find((e) => e.d.kind === 'peer_shared').d;
  assert.strictEqual(d.added[0].length, 80);
  assert.ok(!/[\u0001]/.test(d.added[0]));
  w.roster(A('q'), 'lk-nobody01');
  assert.strictEqual(w.events.filter((e) => e.d.kind === 'peer_shared').length, 1);
  w.links.update('lk-peer0001', { peerName: '' });
  w.roster(A('a', 'r'));
  assert.match(w.pushes[w.pushes.length - 1].body, /^The other Maestro shared r with you/);
  w.links.update('lk-peer0001', { state: 'paused' });
  w.roster(A('a', 'r', 's'));
  assert.strictEqual(w.pushes.length, 2, 'a paused link announces nothing');
  const many = Array.from({ length: 30 }, (_, i) => `a${String(i).padStart(2, '0')}`);
  w.links.update('lk-peer0001', { state: 'active' });
  w.roster(A(...many));
  const last = w.events.filter((e) => e.d.kind === 'peer_shared').pop().d;
  assert.ok(last.added.length <= 20);
  await w.n.stop();
});

test('a push or write failure never breaks the messenger', async () => {
  const w = await rosterWorld({ pushNotice: () => { throw new Error('push down'); } });
  assert.doesNotThrow(() => w.roster(A('helper')));
  assert.strictEqual(w.events.filter((e) => e.d.kind === 'peer_shared').length, 1);
  await w.n.stop();
});

test('switch off: a roster writes no file', async () => {
  const dir = newDir();
  const messenger = Object.assign(new EventEmitter(), { start() {}, stop() {}, activate() {}, onLinkChanged() {}, refreshRoster() {} });
  let on = true;
  const links = fakeLinks([{ id: 'lk-peer0001', name: 'P', kind: 'install', role: 'dialer', state: 'active' }]);
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => on, links, tasks: { init() {} }, createMessenger: () => messenger, linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async () => ({}) }, pushNotice: () => {} });
  await n.start();
  on = false;
  messenger.emit('remote-roster', { linkId: 'lk-peer0001', agents: A('helper'), at: 1 });
  assert.ok(!fs.existsSync(path.join(dir, 'net', 'roster-seen.json')));
  await n.stop();
});

// ---- GET /api/net/links/:id: theirs ----
test('GET link: theirs is the messenger roster, cleaned; [] when unknown', () => {
  fresh();
  const call = (net) => { let out; routes.handle({ method: 'GET' }, {}, { pathname: '/api/net/links/' + LINK.id, isAdminSession: () => true, isOn: () => true, agents: () => [{ name: 'helper' }], jsonResponse: (_r, c, d) => { out = { c, d }; }, net }); return out; };
  assert.deepStrictEqual(call(null).d.theirs, []);
  const net = { messenger: () => ({ remoteRoster: () => [{ slug: 'ab', state: 'busy' }, { slug: 'x\u0002y', state: 'idle' }] }) };
  assert.deepStrictEqual(call(net).d.theirs, [{ name: 'ab', state: 'busy' }, { name: 'xy', state: 'idle' }]);
  assert.deepStrictEqual(call({ messenger: () => { throw new Error('x'); } }).d.theirs, []);
});

test('roster: an empty roster from a connected peer is authoritative; a cleared one is not', async () => {
  const w = await rosterWorld();
  const ev = () => w.events.filter((e) => e.d.kind === 'peer_shared').map((e) => e.d);
  const seen = () => JSON.parse(fs.readFileSync(path.join(w.dir, 'net', 'roster-seen.json'), 'utf8'))['lk-peer0001'];
  w.roster(A('helper'));
  assert.deepStrictEqual(ev().map((d) => d.added), [['helper']]);
  w.roster([], 'lk-peer0001', true);
  assert.strictEqual(ev().length, 1); assert.deepStrictEqual(seen(), ['helper']);
  w.roster(A('helper'));
  assert.strictEqual(ev().length, 1);
  w.roster([], 'lk-peer0001', false);
  assert.strictEqual(ev().length, 2);
  assert.deepStrictEqual([ev()[1].added, ev()[1].removed], [[], ['helper']]);
  assert.match(w.pushes[w.pushes.length - 1].body, /stopped sharing helper/);
  assert.deepStrictEqual(seen(), []);
  w.roster(A('helper'));
  assert.deepStrictEqual(ev()[2].added, ['helper']);
  await w.n.stop();
});

test('status: clear() reports cleared:true, apply() cleared:false', () => {
  const statusMod = require('../lib/net/msg/status.js');
  const got = [];
  const r = statusMod.createRosterReceiver({ onChange: (l, meta) => got.push(meta) });
  assert.strictEqual(r.apply({ full: true, agents: [{ slug: 'a', state: 'idle' }] }), true);
  r.clear();
  assert.deepStrictEqual(got, [{ cleared: false }, { cleared: true }]);
});

test('undo offered only when the server would do it: a replace of A by B has no undoId; an add to [] has one', async () => {
  fresh({ agents: [{ agent: 'helper' }] });
  const t1 = toolAndCtx();
  // the store ends with B in place of A (as a share that replaced A would leave it): putting A back would give A, which is not narrower
  const real = shares.setShare;
  shares.setShare = (id, sh) => real(id, { ...sh, agents: [{ agent: 'scout' }] });
  try { await t1.tool.run({ action: 'propose', link: LINK.id, agent: 'scout' }, t1.ctx); } finally { shares.setShare = real; }
  assert.deepStrictEqual(shares.sharesOf(LINK.id, { anyState: true }).agents.map((a) => a.agent), ['scout']);
  assert.strictEqual(t1.done.length, 1);
  assert.strictEqual(t1.done[0].undoId, null);
  fresh();
  const t2 = toolAndCtx();
  await t2.tool.run({ action: 'propose', link: LINK.id, agent: 'scout' }, t2.ctx);
  assert.ok(t2.done[0].undoId);
});

test('runNetShare takes the request id from runAskUser (onRequestId), not from ask_user events', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const a = src.indexOf('async function runNetShare'); const body = src.slice(a, src.indexOf('\nasync function ', a + 10));
  assert.match(body, /onRequestId/);
  assert.ok(!/onPublish|'ask_user'/.test(body));
  assert.match(src, /onTimeout = null, onRequestId = null \} = \{\}\) \{/);
});
