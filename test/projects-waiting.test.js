'use strict';
// Waiting for you, the server (Part A): a question is listed under the agent that ASKED it (decision.ref.agent), with the question in
// full, when and in which turn; a person's message to the asker clears it (not a message to the lead); a question nobody touched for
// 7 days is "older"; POST /api/projects/:id/not-needed (lib/tasks-view notNeeded) clears it. lib/ comes from a throwaway install.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('projects-waiting-', { copy: ['server.js'] });
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'asker', display: 'Asker', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const tv = L('tasks-view');
const pt = L('project-tool');
const sdk = L('sdk-chat');
const store = L('projects').getProjects();
after(() => { try { fs.rmSync(ISO.root, { recursive: true, force: true }); } catch { /* left for the OS */ } });

const HOUR = 3600000;
const DAY = 24 * HOUR;
const DISPLAY = { lead: 'Lead', asker: 'Asker' };
function deps(over = {}) {
  return {
    handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), projects: () => store.list(), projectStore: () => store, turnProject: () => null,
    display: (n) => DISPLAY[n] || n, icon: () => null,
    canAccessAgent: () => true, isAdmin: true, now: () => Date.now(),
    readStatus: () => null, zoneFor: () => 'UTC', personName: (k) => ({ sam: 'Sam', kim: 'Kim' }[k] || null),
    ...over,
  };
}
const ADMIN = { key: 'owner', isAdmin: true };
const SAM = { key: 'sam', isAdmin: false };
const KIM = { key: 'kim', isAdmin: false };
const P = (r, id) => r.projects.find((p) => p.id === id);
/** A project led by `lead`, waiting for sam on a decision asked by `asker` in turn `turnId`, `agoMs` ago. */
let seq = 0;   // each question is asked a millisecond after the one before (newest wins a tie)
function waiting(title, { lead = 'lead', asker = 'asker', turnId = 'turn-9', agoMs = 5000, text = 'Which photo should go first?' } = {}) {
  const p = store.create({ title, lead, person: { key: 'sam', words: 'do it', at: Date.now() - DAY, ref: null } });
  store.update(p.id, { state: 'waiting_you', decision: { text, ref: { agent: asker, turnId }, at: Date.now() - agoMs + (seq++) } });
  return p.id;
}

test('the item is listed under the asker with the question, when, the turn and the link; the lead is not shown', () => {
  const long = 'Which photo should go first? ' + 'Because the album has many. '.repeat(40);
  const id = waiting('Album', { text: long, turnId: 'turn-77' });
  const p = P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false }) }), id);
  assert.ok(p, 'listed for the person');
  assert.equal(p.state, 'waiting_you');
  assert.equal(p.lead.name, 'asker');
  assert.equal(p.asker, 'asker');
  assert.equal(p.askerName, 'Asker');
  assert.equal(p.question, long.replace(/\s+/g, ' ').trim());
  assert.ok(p.question.length > 600, 'not cut');
  assert.equal(p.turnId, 'turn-77');
  assert.equal(p.askedAt, new Date(store.get(id).decision.at).toISOString());
  assert.equal(p.link.agent, 'asker');
  assert.equal(p.link.at, p.askedAt);
  assert.equal(p.link.turnId, 'turn-77');
  assert.equal(p.older, false);
});

test('an old record without a ref falls back to the lead and has no turn', () => {
  const pr = store.create({ title: 'Old record', lead: 'lead', person: { key: 'sam', words: 'x', at: Date.now(), ref: null } });
  store.update(pr.id, { state: 'waiting_you', decision: 'Go ahead?' });
  const p = P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false }) }), pr.id);
  assert.equal(p.asker, 'lead');
  assert.equal(p.lead.name, 'lead');
  assert.equal(p.turnId, null);
  assert.equal(p.question, 'Go ahead?');
  assert.equal(p.link.agent, 'lead');
});

test('an asker the person may not see is never named', () => {
  const id = waiting('Hidden asker');
  const r = tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false, canAccessAgent: (n) => n !== 'asker' }) });
  const p = P(r, id);
  assert.equal(p.asker, null);
  assert.equal(p.askerName, 'Another agent');
  assert.equal(p.link, null);
});

test('a person\'s message to the asker clears it; a message to the lead (a different agent) does not', () => {
  const id = waiting('Clears by asker');
  sdk.__projects.clearWaitingFor('lead', 'sam');
  assert.equal(store.get(id).state, 'waiting_you', 'the lead did not ask it');
  sdk.__projects.clearWaitingFor('asker', 'kim');
  assert.equal(store.get(id).state, 'waiting_you', 'another person');
  sdk.__projects.clearWaitingFor('asker', 'sam');
  assert.equal(store.get(id).state, null);
});

test('only a decision asked before the message is cleared', () => {
  const id = waiting('Asked later', { agoMs: -60000 });   // dated a minute ahead of now
  sdk.__projects.clearWaitingFor('asker', 'sam');
  assert.equal(store.get(id).state, 'waiting_you');
  store.update(id, { state: null });
});

test('the clearing line in sdk-chat is unchanged and any other state through the tool clears the wait', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(turnTrack\.personKey && \(!turnOrigin \|\| !turnOrigin\.kind \|\| turnOrigin\.kind === 'user'\)\) clearWaitingFor\(agent, turnTrack\.personKey\);/);
  const id = waiting('Tool clears');
  const d = { store, resolve: () => ({ project: id }), turnProject: () => id, turnId: 'turn-x', etaAt: () => null, now: () => Date.now() };
  assert.match(pt.runTool({ state: 'working' }, 'asker', d), /state working/);
  assert.equal(store.get(id).state, 'working');
});

test('the project tool records the asker and the calling turn on the decision', () => {
  const pr = store.create({ title: 'Tool asks', lead: 'lead', person: { key: 'sam', words: 'x', at: Date.now(), ref: null } });
  const d = { store, resolve: () => ({ project: pr.id }), turnProject: () => pr.id, turnId: 'turn-42', etaAt: () => null, now: () => Date.now() };
  pt.runTool({ state: 'waiting_you', decision: 'Pick one?' }, 'asker', d);   // not the lead, but the turn's own project
  const got = store.get(pr.id).decision;
  assert.deepEqual(got.ref, { agent: 'asker', turnId: 'turn-42' });
  assert.ok(Number.isFinite(got.at));
  const p = P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false }) }), pr.id);
  assert.equal(p.asker, 'asker');
  assert.equal(p.turnId, 'turn-42');
});

test('older: a question nobody touched for 7 days; fresh ones are not', () => {
  const id = waiting('Old question', { agoMs: 1000 });
  const at = (days) => () => Date.now() + days * DAY;
  assert.equal(P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false, now: at(6) }) }), id).older, false);
  assert.equal(P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false, now: at(8) }) }), id).older, true);
});

test('not needed: clears the wait and records dismissedAt; 404 unknown; 403 for another member; admin may', () => {
  const id = waiting('Not needed');
  const ask = (viewer, d, pid = id) => tv.notNeeded({ viewer, deps: d, id: pid });
  assert.equal(ask(SAM, deps({ isAdmin: false }), 'pj-deadbeef').status, 404);
  const other = ask(KIM, deps({ isAdmin: false }));
  assert.equal(other.status, 403);
  assert.equal(store.get(id).state, 'waiting_you', 'refused: still waiting');
  const out = ask(SAM, deps({ isAdmin: false }));
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true });
  const s = store.get(id);
  assert.equal(s.state, null);
  assert.ok(Number.isFinite(s.decision.dismissedAt));
  assert.equal(s.decision.text, 'Which photo should go first?');
  assert.equal(P(tv.buildProjects({ viewer: SAM, deps: deps({ isAdmin: false }) }), id), undefined, 'no longer listed as waiting');
  const id2 = waiting('Not needed admin');
  assert.equal(ask(ADMIN, deps(), id2).status, 200);
  assert.equal(store.get(id2).state, null);
});

test('the route is wired in server.js and open to any signed-in user in lib/access', () => {
  const root = path.join(ISO.lib, '..');
  const srv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(srv, /\/api\\\/projects\\\/\(pj-\[0-9a-f\]\{8\}\)\\\/not-needed/);
  assert.match(srv, /tasksLib\.notNeeded\(/);
  const access = L('access');
  assert.deepEqual(access.classifyRoute('/api/projects/pj-0000aaaa/not-needed', 'POST'), { kind: 'session' });
});
