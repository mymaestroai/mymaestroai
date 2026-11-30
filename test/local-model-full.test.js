'use strict';
// The lead's local_model tool in the lead's own hub-started turns (lib/local-model-tool, lib/sdk-chat.js): which turns may raise a card
// (a typed admin turn; a scheduled task, a hand-off report, a job notice or report: the card is for the install's owner), which are
// refused, that every change still waits for Confirm on a card, the journal entry and the change strip after Confirm, Undo, the words
// and the wiring. test/local-model-tool.test.js covers the typed-turn card flow itself.
// Runs against a throwaway install copy (test/helpers/isolated-install.js); nothing of the real install is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall, REAL } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('lmfull-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const lmTool = L('local-model-tool');
const journal = L('settings-journal');
const lm = L('local-models').getLocalModels();
const sdk = L('sdk-chat');
const auth = L('auth').getAuth();
const S = sdk.__settingsTool;

const owner = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const helper = auth.createUser({ login: 'helper@example.com', name: 'Helper', role: 'admin', password: 'helper-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'harbor', model: 'openai/gpt-5.6', display: 'Harbor', category: 'specialist' },
]));
L('model-discovery')._setRunForTest(async () => ({}));

const read = (f) => fs.readFileSync(path.join(REAL, f), 'utf8');
const GGUF = path.join(inst.root, 'models', 'tiny.gguf');
fs.mkdirSync(path.dirname(GGUF), { recursive: true });
fs.writeFileSync(GGUF, 'GGUF');
const model = { engine: 'llama.cpp', path: GGUF };

let n = 0;
const turn = (over = {}) => ({ turnId: `lf-t${++n}`, origin: { kind: 'user' }, personKey: String(owner.id), tainted: false, typed: '', voice: false, ...over });
const hubTurn = (kind, over = {}) => turn({ origin: { kind }, personKey: null, ...over });
const entryOf = (id) => journal.list({ limit: 500 }).find((e) => e.store === 'localmodels' && e.key === `localmodels.${id}`);
const ownerDeps = { ownerPerson: () => ({ id: String(owner.id), isAdmin: true }) };
const HUB_KINDS = ['schedule', 'hand_off_report', 'job_notice', 'job_report'];

/** One local_model call; returns { out, cards, emitted }. onAsk(card) runs while the card is open (before the answer). */
async function run(args, { t = turn(), answer = 'Confirm', stillOffered = () => true, deps = {}, onAsk = null } = {}) {
  const cards = [], emitted = [];
  const tool = lmTool.createLocalModelTool({ rediscover: () => Promise.resolve(), ...deps });
  const ctx = {
    agentName: 'maestro', turn: t, stillOffered,
    emit: (ids) => emitted.push(...ids),
    ask: async (a) => { cards.push(a); if (onAsk) await onAsk(a); return answer; },
  };
  const withReason = args && args.action !== 'list' && !('reason' in args) ? { ...args, reason: 'a reason' } : args;
  const out = await tool.run(withReason, ctx);
  return { out, cards, emitted };
}

// ── the origin matrix ────────────────────────────────────────────────────────────────────────────────
test('a typed admin turn: the card, then (Confirm) the entry journaled by the lead and the change strip drawn', async () => {
  const r = await run({ action: 'add', id: 'lf-a1', model });
  assert.equal(r.cards.length, 1, 'the card');
  assert.equal(r.cards[0].kind, 'local_model');
  assert.deepEqual(r.cards[0].options, ['Confirm', 'Cancel']);
  assert.equal(r.cards[0].adminOnly, true);
  assert.equal(r.cards[0].forUser, String(owner.id));
  assert.match(r.out, /^Local model lf-a1 added\. Agents can use it as local\/lf-a1\..*Undo is in the chat for 24 hours\.$/, r.out);
  assert.ok(lm.models.get('lf-a1'));
  const e = entryOf('lf-a1');
  assert.equal(e.store, 'localmodels'); assert.equal(e.who.kind, 'lead'); assert.equal(e.who.agent, 'maestro'); assert.equal(e.who.user, String(owner.id)); assert.equal(e.why, 'asked in chat');
  assert.deepEqual(r.emitted, [e.id], 'emit(ids) draws the owner\'s change strip');
});

test('schedule, hand_off_report, job_notice and job_report turns: a card for the owner; after Confirm the owner is the journal user', async () => {
  let i = 0;
  for (const kind of HUB_KINDS) {
    const id = `lf-h${++i}`;
    const r = await run({ action: 'add', id, model }, { t: hubTurn(kind), deps: ownerDeps });
    assert.equal(r.cards.length, 1, `${kind}: the card`);
    assert.equal(r.cards[0].forUser, String(owner.id), `${kind}: the card is for the owner`);
    assert.equal(r.cards[0].adminOnly, true);
    assert.deepEqual(r.cards[0].options, ['Confirm', 'Cancel']);
    assert.match(r.out, new RegExp(`^Local model ${id} added\\.`), `${kind}: ${r.out}`);
    const e = entryOf(id);
    assert.equal(e.who.kind, 'lead'); assert.equal(e.who.agent, 'maestro'); assert.equal(e.who.user, String(owner.id), `${kind}: the owner is the journal user`);
    assert.deepEqual(r.emitted, [e.id], `${kind}: emit`);
  }
  // every action asks in a hub-started turn
  for (const [action, extra] of [['disable', {}], ['enable', {}], ['edit', { model: { ctx: 4096 } }], ['remove', {}]]) {
    const r = await run({ action, id: 'lf-h1', ...extra }, { t: hubTurn('schedule'), deps: ownerDeps });
    assert.equal(r.cards.length, 1, action);
  }
  assert.equal(lm.models.get('lf-h1'), null);
});

test('a hub-started turn with the real accounts: the owner is the install\'s owner (not the second admin); no accounts: the one person using it; no owner: refused', async () => {
  const r = await run({ action: 'add', id: 'lf-own1', model }, { t: hubTurn('schedule') });
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].forUser, String(owner.id));
  assert.equal(entryOf('lf-own1').who.user, String(owner.id));
  assert.notEqual(String(owner.id), String(helper.id));
  const none = await run({ action: 'add', id: 'lf-own2', model }, { t: hubTurn('schedule'), deps: { ownerPerson: () => null } });
  assert.equal(none.out, 'Not changed: this Maestro has no owner account to act for.');
  assert.equal(none.cards.length, 0, 'no card without an owner');
  assert.equal(lm.models.get('lf-own2'), null);
  // list in a hub-started turn needs no card
  assert.match((await run({ action: 'list' }, { t: hubTurn('job_notice'), deps: ownerDeps })).out, /"models"/);
  assert.equal((await run({ action: 'list' }, { t: hubTurn('job_notice'), deps: { ownerPerson: () => null } })).out, lmTool.NO_OWNER);
});

test('refused or not offered: a member\'s turn, a member-origin turn, a program\'s API token, consultation, hand_off, alert, task and the other origins', async () => {
  const w = { action: 'add', id: 'lf-no1', model };
  const none = (r, why) => { assert.equal(r.cards.length, 0, `${why}: no card`); };
  // a typed turn of a member: not an admin
  const mem = await run(w, { t: turn({ personKey: String(sam.id) }) });
  assert.equal(mem.out, lmTool.ADMIN_ONLY); none(mem, 'member');
  // a hub-started turn that came from a member (origin.member)
  const mo = await run(w, { t: turn({ origin: { kind: 'schedule', member: true }, personKey: null }), deps: ownerDeps });
  assert.equal(mo.out, lmTool.NOT_OFFERED); none(mo, 'member origin');
  // a typed turn from a program's API token
  const tok = await run(w, { t: turn({ viaToken: true }) });
  assert.equal(tok.out, 'Not changed: local models cannot be changed from a program\'s API token. Ask in the chat.');
  assert.equal(tok.out, lmTool.TOKEN_REFUSED); none(tok, 'token');
  assert.match((await run({ action: 'list' }, { t: turn({ viaToken: true }) })).out, /"models"/, 'list stays allowed from a token');
  // consultations and every other origin
  for (const kind of ['consultation', 'hand_off', 'alert', 'task', 'consult_reply', 'comms', 'build_team']) {
    const r = await run(w, { t: hubTurn(kind), deps: ownerDeps });
    assert.equal(r.out, lmTool.ADMIN_ONLY, kind); none(r, kind);
  }
  assert.equal((await run(w, { stillOffered: () => false })).out, lmTool.NOT_OFFERED, 'not offered at call time');
  assert.equal(lm.models.get('lf-no1'), null, 'nothing written');
  assert.equal(entryOf('lf-no1'), undefined, 'nothing journaled');
});

test('hubTurnOffered: the lead\'s own hub-started turn at depth 0 only', () => {
  const base = { agentName: 'maestro', depth: 0, virtual: false, tigerTeam: false, turn: { origin: { kind: 'schedule' } }, leads: ['maestro'], member: false };
  assert.equal(lmTool.hubTurnOffered(base), true);
  for (const kind of lmTool.HUB_ORIGINS) assert.equal(lmTool.hubTurnOffered({ ...base, turn: { origin: { kind } } }), true, kind);
  assert.deepEqual(lmTool.HUB_ORIGINS, HUB_KINDS);
  for (const bad of [{ depth: 1 }, { virtual: true }, { tigerTeam: true }, { member: true }, { agentName: 'harbor' }, { turn: null }, { turn: {} },
    { turn: { origin: { kind: 'user' } } }, { turn: { origin: { kind: 'consultation' } } }, { turn: { origin: { kind: 'schedule', member: true } } }]) {
    assert.equal(lmTool.hubTurnOffered({ ...base, ...bad }), false, JSON.stringify(bad));
  }
});

// ── every change waits for the owner ─────────────────────────────────────────────────────────────────
test('Cancel (and no answer) changes nothing: typed and hub-started turns', async () => {
  const before = journal.list({ limit: 500 }).filter((e) => e.store === 'localmodels').length;
  for (const t of [turn(), hubTurn('schedule'), hubTurn('hand_off_report'), hubTurn('job_notice'), hubTurn('job_report')]) {
    for (const answer of ['Cancel', 'NO_ANSWER']) {
      const r = await run({ action: 'add', id: 'lf-x1', model }, { t, answer, deps: ownerDeps });
      assert.equal(r.cards.length, 1);
      assert.match(r.out, /^Not changed: the person did not confirm\. The local model lf-x1 is still not there\./, r.out);
      assert.deepEqual(r.emitted, []);
    }
  }
  assert.equal(lm.models.get('lf-x1'), null);
  assert.equal(journal.list({ limit: 500 }).filter((e) => e.store === 'localmodels').length, before, 'no journal entry');
});

test('the reason is required for the card, in a hub-started turn too', async () => {
  const r = await run({ action: 'add', id: 'lf-r1', model, reason: null }, { t: hubTurn('schedule'), deps: ownerDeps });
  assert.match(r.out, /reason/i); assert.equal(r.cards.length, 0);
  assert.equal(lm.models.get('lf-r1'), null);
});

test('after Confirm the same person is checked again: the owner of a hub-started turn, the admin of a typed one; the offer too', async () => {
  // the owner is another person when the answer comes
  let who = { id: String(owner.id), isAdmin: true };
  const a = await run({ action: 'add', id: 'lf-p1', model }, { t: hubTurn('schedule'), deps: { ownerPerson: () => who }, onAsk: () => { who = { id: String(helper.id), isAdmin: true }; } });
  assert.equal(a.out, lmTool.NO_OWNER);
  assert.equal(lm.models.get('lf-p1'), null, 'not written');
  who = { id: String(owner.id), isAdmin: true };   // the owner account is gone when the answer comes
  const b = await run({ action: 'add', id: 'lf-p1', model }, { t: hubTurn('schedule'), deps: { ownerPerson: () => who }, onAsk: () => { who = null; } });
  assert.equal(b.out, lmTool.NO_OWNER);
  assert.equal(lm.models.get('lf-p1'), null);
  // the offer ends while the card is open
  let offered = true;
  const c = await run({ action: 'add', id: 'lf-p2', model }, { t: hubTurn('schedule'), deps: ownerDeps, stillOffered: () => offered, onAsk: () => { offered = false; } });
  assert.match(c.out, /^Not changed: Local models can only be changed in a turn/, c.out);
  assert.equal(lm.models.get('lf-p2'), null);
  // a typed turn: the admin is read again from the turn
  let person = { id: String(owner.id), isAdmin: true };
  const d = await run({ action: 'add', id: 'lf-p3', model }, { deps: { personOf: () => person }, onAsk: () => { person = { id: String(owner.id), isAdmin: false }; } });
  assert.equal(d.out, lmTool.ADMIN_ONLY);
  assert.equal(lm.models.get('lf-p3'), null);
});

// ── journal and Undo ─────────────────────────────────────────────────────────────────────────────────
test('journal and Undo: an add, an edit and a remove (typed and hub-started) are restored to the entry as it was', async () => {
  const ADMIN = { user: String(owner.id), isAdmin: true, isAdminSession: true };
  const add = await run({ action: 'add', id: 'lf-u1', model: { ...model, ctx: 2048 } }, { t: hubTurn('job_report'), deps: ownerDeps });
  const eAdd = entryOf('lf-u1');
  assert.equal(eAdd.who.kind, 'lead'); assert.equal(eAdd.restorable, true);
  assert.deepEqual(add.emitted, [eAdd.id]);
  await run({ action: 'edit', id: 'lf-u1', model: { ctx: 8192 } });
  const eEdit = journal.list({ limit: 500 }).filter((e) => e.store === 'localmodels' && e.key === 'localmodels.lf-u1')[0];
  assert.equal(lm.models.get('lf-u1').ctx, 8192);
  assert.equal(journal.restoreFor(eEdit.id, ADMIN).ok, true);
  assert.equal(lm.models.get('lf-u1').ctx, 2048, 'the entry is as it was');
  await run({ action: 'remove', id: 'lf-u1' }, { t: hubTurn('hand_off_report'), deps: ownerDeps });
  assert.equal(lm.models.get('lf-u1'), null);
  const eRm = journal.list({ limit: 500 }).filter((e) => e.store === 'localmodels' && e.key === 'localmodels.lf-u1')[0];
  assert.equal(journal.restoreFor(eRm.id, ADMIN).ok, true);
  assert.equal(lm.models.get('lf-u1').ctx, 2048, 'the removed model is back');
});

// ── the strip's words, on both pages ─────────────────────────────────────────────────────────────────
test('the change strip says what Maestro did to a local model (one shared file, used by the desktop and the phone)', () => {
  const H = require(path.join(inst.lib, 'ui-settings-help.js'));
  const hs = H.changeLine ? H : (global.window && global.window.hubSettingsHelp) || H;
  const line = (before, after) => hs.changeLine({ store: 'localmodels', key: 'localmodels.m1', name: 'Local model m1', before, after });
  assert.equal(line('not set', 'command, default context, on'), 'Added the local model m1.');
  assert.equal(line('command, default context, on', 'command, context 4096, on'), 'Changed the local model m1.');
  assert.equal(line('command, default context, off', 'command, default context, on'), 'Turned on the local model m1.');
  assert.equal(line('command, default context, on', 'command, default context, off'), 'Turned off the local model m1.');
  assert.equal(line('command, default context, on', 'not set'), 'Removed the local model m1.');
  assert.equal(hs.changeLine({ store: 'settings', key: 'x', name: 'Quiet hours', before: false, after: true }), 'Changed Quiet hours: off → on.');
  for (const page of ['index.html', 'mobile.html']) assert.match(read(page), /<script src="\/ui-settings-help\.js"><\/script>/, `${page} loads the shared strip words`);
  for (const js of ['app.js', 'mobile.js']) assert.match(read(js), /stripLoad\(/, `${js} draws the strip with them`);
});

// ── both tool lists ──────────────────────────────────────────────────────────────────────────────────
function fakeRes() { return { chunks: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } }; }
const fakeSdk = { tool: (name, description, shape, handler, extra) => ({ name, description, shape, handler, extra }), createSdkMcpServer: (o) => o };
function startTurn(agent, over = {}) { const t = { ...turn(over), abortController: new AbortController() }; S.turnRegistry.set(agent, t); return t; }
const gateway = (agent = 'maestro', depth = 0) => sdk.__forOwner.getWorkspaceTools(agent, fakeRes(), depth, false, null);
const client = async (agent = 'maestro', depth = 0) => (await S.buildHubMcpServer(agent, fakeRes(), fakeSdk, { consultationDepth: depth })).tools;

test('tool lists: the lead\'s typed and hub-started turns on both paths, one description; other turns not', async () => {
  for (const kind of HUB_KINDS) {
    startTurn('maestro', { origin: { kind }, personKey: null });
    const g = gateway().find((t) => t.name === 'local_model'), c = (await client()).find((t) => t.name === 'local_model');
    assert.ok(g && c, `${kind}: both paths`);
    assert.equal(g.description, lmTool.DESCRIPTION); assert.equal(c.description, lmTool.DESCRIPTION);
    assert.ok(!gateway().some((t) => t.name === 'change_setting'), `${kind}: change_setting stays typed-turn only`);
  }
  startTurn('maestro');
  assert.equal(gateway().find((t) => t.name === 'local_model').description, lmTool.DESCRIPTION, 'typed turn');
  assert.ok(gateway().some((t) => t.name === 'change_setting'));
  for (const kind of ['consultation', 'hand_off', 'alert', 'task', 'consult_reply']) {
    startTurn('maestro', { origin: { kind }, personKey: null });
    assert.ok(!gateway().some((t) => t.name === 'local_model'), `${kind}: gateway`);
    assert.ok(!(await client()).some((t) => t.name === 'local_model'), `${kind}: client`);
  }
  startTurn('maestro', { origin: { kind: 'schedule', member: true }, personKey: null });
  assert.ok(!gateway().some((t) => t.name === 'local_model'), 'a member\'s schedule turn');
  startTurn('harbor', { origin: { kind: 'schedule' }, personKey: null });
  assert.ok(!gateway('harbor').some((t) => t.name === 'local_model'), 'not the lead');
  startTurn('maestro', { origin: { kind: 'schedule' }, personKey: null });
  assert.ok(!gateway('maestro', 1).some((t) => t.name === 'local_model'), 'depth 1');
});

test('the tool description: where it is offered and that every change waits for the owner\'s Confirm on a card', () => {
  const d = lmTool.TOOL.description;
  assert.equal(d, lmTool.DESCRIPTION);
  assert.match(d, /in a turn they typed, and in your own scheduled tasks, hand-off reports and job notices/);
  assert.match(d, /Every change shows the owner a card with the whole entry and waits for Confirm/);
  assert.ok(!/applies at once|custom program|undo it for 24 hours/i.test(d));
});

// ── the wording that follows ─────────────────────────────────────────────────────────────────────────
test('words: the brief line and the map say where it is offered and that a card waits', () => {
  const map = read('lib/hub-map.js');
  assert.match(map, /'- local_model \(in a turn an admin typed, and in your own scheduled tasks, hand-off reports and job notices\): add, edit, enable, disable or remove a local model; every change shows the owner a card with the full entry and waits for Confirm/);
  assert.ok(!/localModelsAtOnce|atOnce/.test(map), 'no at-once state in the brief');
  const doc = read('docs/HUB-MAP.md');
  assert.ok(!/lead-manages-local-models|askCustomProgram/.test(doc), 'no behaviour change in the map');
  assert.match(doc, /`local_model` tool \(`lib\/local-model-tool\.js`\) is offered by `localModelOffered`[^\n]*every change waits for the owner's Confirm on a card/);
});

// ── sdk-chat wiring and what is gone ─────────────────────────────────────────────────────────────────
test('sdk-chat wiring: both tool lists and runLocalModel use localModelOffered, turnTrack has viaToken, change_setting keeps settingsToolOffered', () => {
  const src = read('lib/sdk-chat.js');
  const uses = src.match(/\.\.\.\(localModelOffered\(agentName, consultationDepth, tigerTeam\)/g) || [];
  assert.equal(uses.length, 2, 'the gateway list and the Claude SDK list');
  assert.equal((src.match(/\.\.\.\(settingsToolOffered\(agentName, consultationDepth, tigerTeam\)/g) || []).length, 2, 'change_setting keeps settingsToolOffered');
  const run = src.slice(src.indexOf('async function runLocalModel('), src.indexOf('function emitSettingsChanged('));
  assert.match(run, /const stillOffered = \(\) => localModelOffered\(agentName, consultationDepth, tigerTeam\)/);
  assert.ok(!/settingsToolOffered/.test(run), 'runLocalModel no longer asks settingsToolOffered directly');
  assert.ok(!/forOwner|handleForOwner|behaviourOn|\bon,/.test(run), 'no owner mark and no behaviour check in runLocalModel');
  const offered = src.slice(src.indexOf('function localModelOffered('), src.indexOf('async function runLocalModel('));
  assert.match(offered, /return settingsToolOffered\(agentName, consultationDepth, tigerTeam\) \|\| localModelToolLib\.hubTurnOffered\(\{/);
  assert.match(offered, /virtual: temporalWorkers\.isVirtual\(agentName\)[^}]*leads: require\('\.\/agents'\)\.ownerLeadNames\(\), member: isMemberTurn\(agentName\)/s);
  assert.ok(!/behaviourOn/.test(offered));
  assert.ok(src.includes("turnTrack = { turnId, origin: turnOrigin, startedAt, detached: false, abortController, tigerTeam: !!tiger_team, personKey, viaToken: !!(ctx && typeof ctx === 'object' && ctx.token === true),"), 'turnTrack carries viaToken');
  assert.ok(!/localModelToolLib\.(descriptionFor|behaviourOn)/.test(src), 'no state-dependent description or behaviour check');
});

test('no behaviour change, no at-once path and no custom-program question remain', () => {
  const tool = read('lib/local-model-tool.js');
  assert.ok(!/isOn\(|behaviour-changes|lead-manages-local-models|ctx\.on|askCustomProgram|isCustomProgram|descriptionFor|forOwner|DESCRIPTION_ON/.test(tool.replace(/^\/\/.*$/gm, '')));
  assert.ok(!/lead-manages-local-models|askCustomProgram/.test(read('lib/hub-map.js')));
  assert.ok(!/lead-manages-local-models|askCustomProgram/.test(read('lib/sdk-chat.js')));
  assert.ok(!/lead-manages-local-models/.test(read('templates/behaviour-changes.json')));
  assert.equal(typeof lmTool.behaviourOn, 'undefined'); assert.equal(typeof lmTool.descriptionFor, 'undefined');
  assert.equal(typeof auth.ownerUser, 'function', 'auth exports ownerUser for the owner lookup');
});
