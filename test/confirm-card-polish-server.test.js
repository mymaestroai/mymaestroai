'use strict';
// Confirm-card polish (server side): S1 the hub's confirm cards (behaviour, model offer, data connector, team lines) are choices only
// (choicesOnly: no Skip, no typed answer; never for the agent's own ask_user); S2 the words on the fixed cards' buttons travel in the change
// (yesLabel / noLabel; the answers stay Confirm / Cancel); S3 "same in effect" on the box and the command lockbox; S5 the research offer's
// reason does not repeat the question; S6 the behaviour card's whole text; S7 the no-answer words 'carry-on'. (S4, the reason only when a
// card shows, is in test/settings-tool.test.js.)
// Runs against a throwaway install copy (test/helpers/isolated-install.js): nothing under the real data/ is touched; no model or network call.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('card-polish-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json'] });
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const AGENTS_FILE = path.join(inst.data, 'agents.json');
const baseAgents = [
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel Bright', icon: '🦉', category: 'specialist', owner: admin.id },
];
fs.writeFileSync(AGENTS_FILE, JSON.stringify(baseAgents));
const sdk = L('sdk-chat');
const settingsTool = L('settings-tool');
const cardReason = L('card-reason');
const behaviourSwitch = L('behaviour-switch');
const bus = L('hub-events').events;
const { runAskUser, buildHubMcpServer, pendingQuestions } = sdk.__askUser;
const S = sdk.__settingsTool;
const BOX = 'OPT-0053', LOCK = 'OPT-0054', HALT = 'OPT-0542';

fs.mkdirSync(path.join(inst.data, 'conversations'), { recursive: true });
after(() => { pendingQuestions.clear(); });

function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch {} } return out; } };
}
const questionsOf = (res) => res.events().map((e) => e.gateway).filter((g) => g && g.type === 'ask_user_question');
const tick = () => new Promise((r) => setImmediate(r));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; let v; while (!(v = fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return v; };
let turnN = 0;
function startTurn(agent, over = {}) {
  const t = { turnId: `${agent}-t${++turnN}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, abortController: new AbortController(), ...over };
  S.turnRegistry.set(agent, t);
  return t;
}
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
const ask = (id, text, who = admin.id) => sdk.handleAskResponse({ request_id: id, answers: { 0: text }, agent: 'hazel' }, { isAdmin: true, personKey: who });
const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');

// ── S1: choices only ──────────────────────────────────────────────────────────────────────────────

test('S1: a hub card with choicesOnly: the stream event, the hub event and the remembered question say so; no Skip; only an exact button label is an answer', async () => {
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  const res = fakeRes();
  try {
    const p = runAskUser('hazel', res, { question: 'Turn it on?', options: ['Turn on', 'Leave as is'], header: 'Changes to how agents behave', allow_skip: false, choicesOnly: true, adminOnly: true, kind: 'behaviour_change', reason: 'You asked.', reasonFrom: 'agent' });
    await tick();
    const [ev] = questionsOf(res);
    assert.equal(ev.choicesOnly, true, 'stream event');
    assert.deepEqual(ev.questions[0].options.map((o) => o.label), ['Turn on', 'Leave as is'], 'no Skip');
    assert.equal(seen.find((e) => e.request_id === ev.request_id).choicesOnly, true, 'hub event');
    assert.deepEqual(seen.find((e) => e.request_id === ev.request_id).options, ['Turn on', 'Leave as is']);
    assert.equal(bus.questionFor('hazel').choicesOnly, true, 'remembered question');
    assert.ok(pendingQuestions.get(ev.request_id).fixedOptions, 'only an option label counts');
    // typed words are refused and the card stays open: other letters, spaces around, other case, Skip, an empty answer
    for (const typed of ['turn on', ' Turn on ', 'Turn on please', 'Skip', 'yes', '']) {
      assert.deepEqual(ask(ev.request_id, typed), { success: false, error: 'Press one of the buttons on the card.' }, JSON.stringify(typed));
    }
    assert.ok(pendingQuestions.get(ev.request_id), 'still waiting');
    // the button's own label is the answer
    assert.deepEqual(ask(ev.request_id, 'Turn on'), { success: true });
    assert.equal(await p, 'Turn on');
  } finally { off(); }

  // a card that has not asked for it keeps the typed answer and the Skip choice
  const res2 = fakeRes();
  const p2 = runAskUser('hazel', res2, { question: 'Which?', options: ['A', 'B'] });
  await tick();
  const [ev2] = questionsOf(res2);
  assert.ok(!('choicesOnly' in ev2));
  assert.deepEqual(ev2.questions[0].options.map((o) => o.label), ['A', 'B', 'Skip']);
  assert.equal(bus.questionFor('hazel').choicesOnly, undefined);
  assert.deepEqual(ask(ev2.request_id, 'something typed'), { success: true });
  assert.equal(await p2, 'something typed');

  // a typed answer that is not a label is no answer for the caller either (NO_ANSWER when it arrives some other way)
  assert.equal(await runAskUser('hazel', fakeRes(), { question: 'Q?', options: ['Allow', "Don't allow"], allow_skip: false, choicesOnly: true }, { timeoutMs: 20 }), 'NO_ANSWER');
});

test('S1: the agent\'s own ask_user never makes a choices-only card, even when the model passes choicesOnly; agentAskArgs drops it', async () => {
  assert.equal(sdk.__teamPlan.agentAskArgs({ question: 'q', choicesOnly: true, allow_skip: false }).choicesOnly, undefined);
  const res = fakeRes();
  const server = await buildHubMcpServer('hazel', res, sdkStub, {});
  const tool = server.tools.find((t) => t.name === 'ask_user');
  const p = tool.handler({ question: 'Which?', options: ['A', 'B'], reason: 'To pick.', choicesOnly: true });
  await tick();
  const [ev] = questionsOf(res);
  assert.ok(!('choicesOnly' in ev), 'not on the event');
  assert.equal(bus.questionFor('hazel').choicesOnly, undefined, 'not remembered');
  assert.equal(pendingQuestions.get(ev.request_id).fixedOptions, null, 'a typed answer still counts');
  assert.ok(ev.questions[0].options.some((o) => o.label === 'Skip'), 'Skip stays');
  ask(ev.request_id, 'my own words');
  assert.equal((await p).content[0].text, 'my own words');
});

test('S1: behaviour_change, model_offer, connector_access and team_set pass allow_skip false and choicesOnly; research keeps its Skip and typed box; team_plan is untouched', () => {
  for (const [header, kind] of [['Changes to how agents behave', 'behaviour_change'], ['Model suggestion', 'model_offer'], ['Data connector access', 'connector_access'], ['Team lines', 'team_set']]) {
    assert.match(src, new RegExp(`header: '${header}', allow_skip: false, choicesOnly: true, adminOnly: true,.*kind: '${kind}'`), kind);
  }
  assert.doesNotMatch(src, /kind: 'deep_research'[^\n]*choicesOnly/);
  assert.doesNotMatch(fs.readFileSync(path.join(inst.lib, 'team-plan.js'), 'utf8'), /choicesOnly/);
  assert.doesNotMatch(fs.readFileSync(path.join(inst.lib, 'research.js'), 'utf8'), /choicesOnly/);
});

test('S1 through sdk-chat: the behaviour card is choices only; a typed "Turn on" with other letters is refused; Leave as is changes nothing', async () => {
  const TP = sdk.__teamPlan;
  startTurn('maestro');
  TP.ownerTurnAgents.add('maestro');
  const res = fakeRes();
  try {
    const p = TP.runBehaviourSwitch('maestro', res, { action: 'on', id: 'work-check-ins', reason: 'You asked for check-ins.' }, 0, null);
    const ev = await until(() => questionsOf(res)[0]);
    assert.ok(ev, 'card sent');
    assert.equal(ev.choicesOnly, true);
    assert.equal(ev.kind, 'behaviour_change');
    // changed on purpose (confirm-card polish 2): the safe answer first; the card names the go-ahead
    assert.deepEqual(ev.questions[0].options.map((o) => o.label), ['Leave as is', 'Turn on']);
    assert.equal(ev.yesLabel, 'Turn on');
    assert.equal(bus.questionFor('maestro').yesLabel, 'Turn on', 'remembered question');
    assert.equal(bus.questionFor('maestro').choicesOnly, true);
    assert.equal(sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'turn on' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id }).success, false);
    assert.equal(sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Leave as is' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id }).success, true);
    assert.equal(await p, behaviourSwitch.NOT_CONFIRMED);
  } finally {
    for (const ev of questionsOf(res)) { try { sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Leave as is' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id }); } catch { /* answered */ } }
    TP.ownerTurnAgents.delete('maestro'); S.turnRegistry.delete('maestro');
  }
});

// ── S2: the words on the buttons ──────────────────────────────────────────────────────────────────

let tn = 0;
const settingsTurn = (over = {}) => ({ turnId: `cp-t${++tn}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over });
async function runSettingWith(deps, args, { answer = 'Cancel' } = {}) {
  const cards = [];
  const st = settingsTool.createSettingsTool({ folders: () => [], keptJobs: () => [], heldTasks: () => [], ...deps });
  const ctx = { agentName: 'maestro', turn: settingsTurn(), stillOffered: () => true, emit: () => {}, onAgentChanged: null,
    ask: async (a) => { cards.push(a); return typeof answer === 'function' ? answer(a, cards.length - 1) : answer; } };
  return { out: await st.run(args, ctx), cards };
}
const setAgent = (name, patch) => { const all = JSON.parse(JSON.stringify(baseAgents)); Object.assign(all.find((a) => a.name === name), patch); fs.writeFileSync(AGENTS_FILE, JSON.stringify(all)); };
const NAME = 'Hazel Bright';

test('S2: the settings change card and the Stop / Resume cards carry the button words; the options stay Confirm / Cancel; cleanChange keeps them', async () => {
  const one = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(one.cards.length, 1, one.out);
  assert.equal(one.cards[0].change.yesLabel, 'Yes, change it');
  assert.equal(one.cards[0].change.noLabel, 'No, leave it');
  assert.deepEqual(one.cards[0].options, ['Confirm', 'Cancel']);

  const stop = await runSettingWith({}, { action: 'set', setting: HALT, value: 'stopped' });
  assert.equal(stop.cards.length, 1, stop.out);
  assert.equal(stop.cards[0].change.yesLabel, 'Yes, stop all agents');
  assert.equal(stop.cards[0].change.noLabel, 'No, keep them running');
  assert.deepEqual(stop.cards[0].options, ['Confirm', 'Cancel']);
  assert.match(stop.out, /^Not changed: the person did not confirm/);

  const c = S.cleanChange({ name: 'N', yesLabel: 'Yes, do it', noLabel: 'No, leave it', sameEffect: 'Same.' });
  assert.equal(c.yesLabel, 'Yes, do it');
  assert.equal(c.noLabel, 'No, leave it');
  assert.equal(c.sameEffect, 'Same.');
  const bad = S.cleanChange({ name: 'N', yesLabel: 5, noLabel: '  ', sameEffect: {} });
  assert.ok(!('yesLabel' in bad) && !('noLabel' in bad) && !('sameEffect' in bad));
});

test('S2: the Resume card words (the stopped state is made by the real switch)', async () => {
  const settingsApply = L('settings-apply');
  const rec = L('settings-records').byId(HALT);
  let r;
  try { r = await settingsApply.apply({ record: rec, value: 'stopped', user: admin, isAdmin: true, ownSession: false, actor: { kind: 'person', user: admin.id } }); } catch { r = null; }
  const resume = await runSettingWith({}, { action: 'set', setting: HALT, value: 'running' });
  if (r && r.ok) {
    assert.equal(resume.cards.length, 1, resume.out);
    assert.equal(resume.cards[0].change.yesLabel, 'Yes, resume all agents');
    assert.equal(resume.cards[0].change.noLabel, 'No, keep them stopped');
    assert.deepEqual(resume.cards[0].options, ['Confirm', 'Cancel']);
    await settingsApply.apply({ record: rec, value: 'running', user: admin, isAdmin: true, ownSession: false, actor: { kind: 'person', user: admin.id } });
  } else assert.fail(`the stop could not be made here: ${JSON.stringify(r)}`);
  const stSrc = fs.readFileSync(path.join(inst.lib, 'settings-tool.js'), 'utf8');
  assert.match(stSrc, /yesLabel: 'Yes, resume all agents', noLabel: 'No, keep them stopped'/);
  assert.match(stSrc, /yesLabel: 'Yes, stop all agents', noLabel: 'No, keep them running'/);
});

// ── S3: same in effect ────────────────────────────────────────────────────────────────────────────

const PINNING_BOX = (words) => `Nothing changes in practice today: this only keeps ${NAME} ${words} even if the default changes later.`;
const UNPINNING = `Nothing changes in practice today: ${NAME} follows the default from now on, which is the same today.`;

test('S3: the box: pinning (inherit -> explicit) and unpinning (explicit -> inherit) say nothing changes in practice; the card still shows and the change still applies', async () => {
  setAgent('hazel', {});   // stored: inherit
  const pinIn = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' });
  assert.equal(pinIn.cards.length, 1, pinIn.out);
  assert.equal(pinIn.cards[0].change.sameEffect, PINNING_BOX('in a box'));
  assert.equal(pinIn.cards[0].fixed, true, 'the card still shows');

  const pinOut = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(pinOut.cards[0].change.sameEffect, PINNING_BOX('outside a box'));

  // unpinning: stored explicit, the default gives the same
  setAgent('hazel', { sandbox: 'container' });
  const unIn = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(unIn.cards.length, 1, unIn.out);
  assert.equal(unIn.cards[0].change.sameEffect, UNPINNING);
  setAgent('hazel', { sandbox: 'off' });
  const unOut = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(unOut.cards[0].change.sameEffect, UNPINNING);

  // it still applies on Confirm: nothing is blocked
  setAgent('hazel', {});
  const done = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' }, { answer: 'Confirm' });
  assert.match(done.out, /^Changed /, done.out);
  assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).find((a) => a.name === 'hazel').sandbox, 'container');
  setAgent('hazel', {});
});

test('S3: the command lockbox: the same two cases with its own words', async () => {
  setAgent('hazel', {});   // stored: inherit
  const pin = await runSettingWith({ lockboxDefault: () => 'off' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(pin.cards.length, 1, pin.out);
  assert.equal(pin.cards[0].change.sameEffect, `Nothing changes in practice today: this only keeps ${NAME}'s command lockbox at off even if the default changes later.`);
  const pinW = await runSettingWith({ lockboxDefault: () => 'watch' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'watch', reason: 'r' });
  assert.equal(pinW.cards[0].change.sameEffect, `Nothing changes in practice today: this only keeps ${NAME}'s command lockbox at watch (only report) even if the default changes later.`);
  setAgent('hazel', { lockbox: 'enforce' });
  const un = await runSettingWith({ lockboxDefault: () => 'enforce' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(un.cards[0].change.sameEffect, UNPINNING);
  setAgent('hazel', {});
});

test('S3: a normal change has no sameEffect; the box\'s inherit meaning says what the default is for the agent today', async () => {
  setAgent('hazel', {});
  // the default boxes the agent: going outside a box really changes
  const real = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(real.cards.length, 1, real.out);
  assert.ok(!('sameEffect' in real.cards[0].change));
  // the default does not box the agent: going into a box really changes
  const real2 = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' });
  assert.ok(!('sameEffect' in real2.cards[0].change));
  // lockbox: inherit resolves to off, a change to enforce is real
  const real3 = await runSettingWith({ lockboxDefault: () => 'off' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'enforce', reason: 'r' });
  assert.ok(!('sameEffect' in real3.cards[0].change));
  // explicit to explicit
  setAgent('hazel', { sandbox: 'container' });
  const real4 = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.ok(!('sameEffect' in real4.cards[0].change));
  // explicit to inherit where the default differs
  const real5 = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.ok(!('sameEffect' in real5.cards[0].change));
  assert.equal(real5.cards[0].change.meaning, `${NAME} would follow the default for a box, which is outside a box for ${NAME} today.`);
  setAgent('hazel', { sandbox: 'off' });
  const real6 = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(real6.cards[0].change.meaning, `${NAME} would follow the default for a box, which is in a box for ${NAME} today.`);
  assert.doesNotMatch(real6.cards[0].change.meaning, /family default/);
  setAgent('hazel', {});
});

// ── E1 (Easel): a same-in-practice change is worded as a choice to keep or to follow the default ───────

test('E1: box pinning and unpinning: the question and the button words; round 1 keeps the "It is now" prefix; no restart on the card', async () => {
  setAgent('hazel', {});   // stored: inherit
  const pinIn = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' });
  const c = pinIn.cards[0];
  assert.equal(c.question, `Keep ${NAME} in a box, even if the default changes later?`);
  assert.equal(c.change.yesLabel, 'Yes, keep it this way');
  assert.equal(c.change.noLabel, 'No, follow the default');
  assert.equal(c.change.restartKind, '');
  assert.equal(c.change.restart, false);
  assert.ok(c.change.sameEffect, 'the In practice row stays');
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  const pinOut = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(pinOut.cards[0].question, `Keep ${NAME} outside a box, even if the default changes later?`);

  setAgent('hazel', { sandbox: 'container' });
  const unIn = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(unIn.cards[0].question, `Let ${NAME} follow the default for the box (in a box today)?`);
  assert.equal(unIn.cards[0].change.yesLabel, 'Yes, follow the default');
  assert.equal(unIn.cards[0].change.noLabel, 'No, keep it as it is');
  assert.equal(unIn.cards[0].change.restartKind, '');
  assert.equal(unIn.cards[0].change.restart, false);
  setAgent('hazel', { sandbox: 'off' });
  const unOut = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.equal(unOut.cards[0].question, `Let ${NAME} follow the default for the box (outside a box today)?`);

  // round 1: the box changes (to the default's own word) while the first card is open
  setAgent('hazel', {});
  const r1 = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' }, {
    answer: (card, i) => { if (i === 0) { setAgent('hazel', { sandbox: 'off' }); return 'Confirm'; } return 'Cancel'; },
  });
  assert.equal(r1.cards.length, 2, r1.out);
  assert.equal(r1.cards[0].question, `Keep ${NAME} in a box, even if the default changes later?`);
  assert.ok(r1.cards[1].question.startsWith('It is now outside a box. '), r1.cards[1].question);
  setAgent('hazel', {});
});

test('E1: the command lockbox pinning and unpinning words; a real change keeps the normal words and its restart line', async () => {
  setAgent('hazel', {});
  const pin = await runSettingWith({ lockboxDefault: () => 'watch' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'watch', reason: 'r' });
  assert.equal(pin.cards[0].question, `Keep ${NAME}'s command lockbox at watch (only report), even if the default changes later?`);
  assert.equal(pin.cards[0].change.yesLabel, 'Yes, keep it this way');
  assert.equal(pin.cards[0].change.noLabel, 'No, follow the default');
  assert.equal(pin.cards[0].change.restartKind, '');
  setAgent('hazel', { lockbox: 'enforce' });
  const un = await runSettingWith({ lockboxDefault: () => 'enforce' }, { action: 'set', setting: LOCK, agent: 'hazel', value: 'inherit', reason: 'r' });
  assert.match(un.cards[0].question, new RegExp(`^Let ${NAME} follow the default for the command lockbox \\(.+ today\\)\\?$`));
  assert.equal(un.cards[0].change.yesLabel, 'Yes, follow the default');
  assert.equal(un.cards[0].change.noLabel, 'No, keep it as it is');

  // a real change: the old question, labels and restart line
  setAgent('hazel', {});
  const real = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.match(real.cards[0].question, /^Change ".+" for Hazel Bright, from /);
  assert.equal(real.cards[0].change.yesLabel, 'Yes, change it');
  assert.equal(real.cards[0].change.restartKind, 'agent-session');
  assert.equal(real.cards[0].change.restart, true);
  setAgent('hazel', {});
});

test('E1: a same-in-practice box change does not rebuild the box (no session reset); a real box change still does', async () => {
  const settingsApply = L('settings-apply');
  const removed = [];
  settingsApply._setSandboxRemover((rec) => removed.push(rec.name));
  try {
    setAgent('hazel', {});
    const pinned = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' }, { answer: 'Confirm' });
    assert.match(pinned.out, /^Changed /, pinned.out);
    assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).find((a) => a.name === 'hazel').sandbox, 'container', 'still saved');
    const unpinned = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'inherit', reason: 'r' }, { answer: 'Confirm' });
    assert.match(unpinned.out, /^Changed /, unpinned.out);
    assert.deepEqual(removed, [], 'the box was not removed, so the session was not ended');

    // a real change: the default boxes the agent, the person takes it out of the box
    setAgent('hazel', {});
    const real = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' }, { answer: 'Confirm' });
    assert.match(real.out, /^Changed /, real.out);
    assert.deepEqual(removed, ['hazel'], 'a real change still rebuilds the box');
  } finally { settingsApply._setSandboxRemover(null); setAgent('hazel', {}); }
});

// ── E2 (Easel): Stop all's yes is dangerous ─────────────────────────────────────────────────────────

test('E2: the Stop card\'s change has yesDanger true; Resume and the other change cards do not; cleanChange keeps it only when boolean true', async () => {
  const stop = await runSettingWith({}, { action: 'set', setting: HALT, value: 'stopped' });
  assert.equal(stop.cards[0].change.yesDanger, true);
  const other = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.ok(!('yesDanger' in other.cards[0].change));
  assert.equal(S.cleanChange({ name: 'N', yesDanger: true }).yesDanger, true);
  for (const bad of ['true', 1, {}, null, false, undefined]) assert.ok(!('yesDanger' in S.cleanChange({ name: 'N', yesDanger: bad })), String(bad));
  assert.ok(!('yesDanger' in S.cleanChange({ name: 'N' })));
  const stSrc = fs.readFileSync(path.join(inst.lib, 'settings-tool.js'), 'utf8');
  assert.match(stSrc, /yesLabel: 'Yes, stop all agents', noLabel: 'No, keep them running', yesDanger: true/);
  assert.doesNotMatch(stSrc, /yesLabel: 'Yes, resume all agents'[^\n]*yesDanger/);
});

// ── S5: the research offer's reason ───────────────────────────────────────────────────────────────

test('S5: the research offer uses the agent\'s own reason when its call has one, else the hub\'s sentence that does not repeat the question', () => {
  assert.match(src, /kind: 'deep_research', \.\.\.\(reasonOk \? \{ reason: reasonGiven, reasonFrom: 'agent' \} : \{ reason: RESEARCH_OFFER_WHY, reasonFrom: 'hub' \}\)/);
  // changed on purpose (confirm-card polish 2): the hub's words, shown as "Why: this looks like a question that needs several sources."
  assert.match(src, /const RESEARCH_OFFER_WHY = 'this looks like a question that needs several sources\.';/);
  assert.doesNotMatch(src, /reason: `Research this question:/);
  // the field exists on the offer already (own_work uses it): no new required field
  assert.match(src, /const reasonGiven = typeof a\.reason === 'string'/);
});

// ── S6: the whole feature text ────────────────────────────────────────────────────────────────────

test('S6: aboutOf returns the whole changes text (1200, … when cut) and the whole costs text (400); cleanAbout allows 1600', async () => {
  const os = require('node:os');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-bsw-'));
  const long = (n, w) => `${w} first. ${'x'.repeat(n)}`;
  const items = [
    { id: 'short', title: 'S', state: 'pending', leadMay: true, changes: 'One. Two. Three.', costs: 'Small. Smaller.' },
    { id: 'long', title: 'L', state: 'pending', leadMay: true, changes: long(1500, 'Big'), costs: long(600, 'Pricey') },
    { id: 'exact', title: 'E', state: 'pending', leadMay: true, changes: 'a'.repeat(1200), costs: 'b'.repeat(400) },
  ];
  const sw = behaviourSwitch.createBehaviourSwitch({ changes: { list: () => items, decide: async () => {} }, agents: () => [], push: { notify: () => null }, auditFile: path.join(d, 'log.jsonl'), afterChange: async () => {} });
  assert.deepEqual(sw.aboutOf('short'), { what: 'One. Two. Three.', cost: 'Small. Smaller.' }, 'every sentence, not the first');
  const a = sw.aboutOf('long');
  assert.equal(a.what.length, 1200);
  assert.ok(a.what.endsWith('…') && a.what.startsWith('Big first. xxx'));
  assert.equal(a.cost.length, 400);
  assert.ok(a.cost.endsWith('…') && a.cost.startsWith('Pricey first. xxx'));
  const e = sw.aboutOf('exact');
  assert.equal(e.what, 'a'.repeat(1200), 'at the cap: not cut');
  assert.equal(e.cost, 'b'.repeat(400));
  fs.rmSync(d, { recursive: true, force: true });

  const res = fakeRes();
  const p = runAskUser('hazel', res, { question: 'Q?', kind: 'behaviour_change', about: `${'w'.repeat(2000)}` });
  await tick();
  const [ev] = questionsOf(res);
  assert.equal(ev.about.length, 1700);
  ask(ev.request_id, 'x');
  await p;
});

// ── S7: the no-answer words ───────────────────────────────────────────────────────────────────────

test('S7: carry-on for the agent\'s own ask_user and the research offer; the hub confirm cards keep nothing; the agent cannot set it', async () => {
  assert.ok(cardReason.ON_NO_ANSWER.includes('carry-on'));
  assert.deepEqual(cardReason.ON_NO_ANSWER.slice(0, 2), ['nothing', 'quick-research']);
  assert.ok(cardReason.ON_NO_ANSWER.includes('research-limit'));
  assert.ok(cardReason.ON_NO_ANSWER.includes('research-count'), 'review r1: an unreadable research count has its own word');

  const res = fakeRes();
  const server = await buildHubMcpServer('hazel', res, sdkStub, {});
  const tool = server.tools.find((t) => t.name === 'ask_user');
  const p = tool.handler({ question: 'Which?', reason: 'To pick.', onNoAnswer: 'nothing' });   // the agent's own value is dropped; the hub says carry-on
  await tick();
  const [ev] = questionsOf(res);
  assert.equal(ev.onNoAnswer, 'carry-on');
  assert.equal(bus.questionFor('hazel').onNoAnswer, 'carry-on');
  ask(ev.request_id, 'x');
  await p;

  // the hub's own confirm card keeps 'nothing'; a hub caller can say 'carry-on' (the research offer)
  const res2 = fakeRes();
  const p2 = runAskUser('hazel', res2, { question: 'Change?', options: ['Confirm', 'Cancel'], allow_skip: false, fixed: true, change: { name: 'N', before: 'a', after: 'b', meaning: 'm' }, kind: 'change_setting', reason: 'r' });
  await tick();
  assert.equal(questionsOf(res2)[0].onNoAnswer, 'nothing');
  ask(questionsOf(res2)[0].request_id, 'Cancel');
  await p2;
  const res3 = fakeRes();
  const p3 = runAskUser('hazel', res3, { question: 'Research it?', options: ['Yes, quick', 'No'], kind: 'deep_research', reason: 'r', reasonFrom: 'hub', onNoAnswer: 'carry-on' });
  await tick();
  assert.equal(questionsOf(res3)[0].onNoAnswer, 'carry-on');
  ask(questionsOf(res3)[0].request_id, 'No');
  await p3;

  // the research offer: carry-on unless the auto run is on; approvals stay 'denied'; quick-research is unchanged
  assert.match(src, /onNoAnswer: auto \? \(cardBlock === 'count' \? 'research-count' : cardBlock \? 'research-limit' : 'quick-research'\) : 'carry-on'/);
  assert.match(src, /const own = \(\) => \(\{ \.\.\.agentAskArgs\(args\), onNoAnswer: 'carry-on' \}\);/);
  assert.doesNotMatch(src, /onNoAnswer: 'carry-on'[^\n]*kind: 'change_setting'/);
  assert.match(fs.readFileSync(path.join(inst.lib, 'approvals.js'), 'utf8'), /onNoAnswer: 'denied'|'denied'/);
});
