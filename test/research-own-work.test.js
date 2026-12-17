'use strict';
// Deep research for an agent's own work never waits on the person (change 'research-own-work'): the offer's "for" and "reason",
// the quick grant the hub gives without a card, the card's wait and the quick run after no answer, the daily caps, stop and
// make-it-thorough, the report's first line, the status fields, the routes' access, the settings and the tool's shape.
// The deep_research handler runs against stand-ins (the real lib/research, lib/research-prefs and its run store); no network,
// no real model, no real client.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('research-own-work-');
const research = require(path.join(ISO.inst, 'lib', 'research.js'));
const prefsLib = require(path.join(ISO.inst, 'lib', 'research-prefs.js'));
const thoroughLib = require(path.join(ISO.inst, 'lib', 'research-thorough.js'));
const REAL = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(REAL, 'lib', 'sdk-chat.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(REAL, 'server.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, n = 300) { for (let i = 0; i < n; i++) { if (fn()) return; await tick(); } throw new Error('condition not reached'); }
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'row-'));

const SUBS = ['one', 'two'];
const CAP_TEXT = 'The daily limit for research started by agents is reached; go on without it and say so in your report.';
const GRANT = /^Go ahead at the quick level: plan 2 to 8 sub-questions that together answer it, then call deep_research with action "start", the same question, sub_questions and level "quick"\. It runs in the background and its report comes back to you here; carry on with your work meanwhile\.$/;

// ── the handler on stand-ins ──
function load({ ons = ['deep-research', 'research-own-work'], settings = {}, agents = [], askAnswer = 'Yes', model = 'claude-sdk/claude-test-big', startOk = true, pushBreaks = '', modelFn = null, realAsk = null, runnerExtra = null } = {}) {
  const a = SRC.indexOf('// ── Deep research (lib/research');
  const b = SRC.indexOf('// behaviour_change: offered by the same rule');
  assert.ok(a > 0 && b > a, 'the deep research block is there');
  let t = 10_000_000;
  let clock = new Date(2026, 10, 25, 12, 0, 0).getTime();
  const dir = tmpDir();
  const prefs = prefsLib.createResearchPrefs({ file: path.join(dir, 'research-prefs.json'), now: () => t });
  const store = research.createRunStore({ file: path.join(dir, 'research-runs.json'), now: () => clock });
  const asked = [];
  const started = [];
  const pushes = [];
  const turnRegistry = new Map();
  const live = { ...settings };
  const mods = {
    './behaviour-changes': { isOn: (id) => ons.includes(id) },
    './settings': { getSetting: (k) => live[k] },
    './agents': { getAgentsSync: () => agents },
    './tool-policy': require(path.join(ISO.inst, 'lib', 'tool-policy.js')),
    './research-thorough': thoroughLib,
    './push': { getPush: () => {
      if (pushBreaks === 'getPush') throw new Error('push is down');
      return {
        notify: (p, o) => { if (pushBreaks === 'notify') throw new Error('boom'); if (pushBreaks === 'rejects') return Promise.reject(new Error('rejected')); pushes.push({ via: 'notify', p, o }); return Promise.resolve({ sent: 1 }); },
        notifyUsers: (p, ids, o) => { pushes.push({ via: 'notifyUsers', p, ids, o }); return Promise.resolve({ sent: 1 }); },
      };
    } },
  };
  const ctx = vm.createContext({
    require: (m) => { if (!(m in mods)) throw new Error('unexpected require ' + m); return mods[m]; },
    temporalWorkers: { isVirtual: () => false, noteFor: () => '', getVirtual: () => null },
    access: require(path.join(ISO.inst, 'lib', 'access.js')),
    handOffOfTurn: () => null,
    hubAuthMod: { getAuth: () => ({ hasUsers: () => true, admins: () => [{ id: 'u_owner', createdAt: '2026-01-01' }] }) },
    adminIdSet: () => new Set(['u_owner']),
    path, fs, console, Promise,
    researchLib: research,
    researchPrefsLib: { getResearchPrefs: () => prefs, CHOICES: prefsLib.CHOICES, LEVELS: prefsLib.LEVELS },
    turnRegistry,
    getAgentModel: modelFn || (async () => model),
    // 'TIMEOUT' stands for the wait's own timer ending the card (the real runAskUser then calls opts.onTimeout); a typed NO_ANSWER does not
    runAskUser: realAsk ? async (agent, res, card, opts) => { asked.push({ card, opts }); return realAsk(agent, res, card, opts); } : async (agent, res, card, opts) => {
      asked.push({ card, opts });
      const v = typeof askAnswer === 'function' ? askAnswer() : askAnswer;
      if (v === 'TIMEOUT') { if (opts && typeof opts.onTimeout === 'function') opts.onTimeout(); return 'NO_ANSWER'; }
      return v;
    },
    runSpawnWorkers: async () => 'x', wakeAgent: async () => {}, refreshWorkerCatalog: async () => ({ available: [] }), memberWorkerModels: () => null,
  });
  vm.runInContext(SRC.slice(a, b) + `
this.run = runDeepResearch; this.guidance = researchGuidanceFor; this.setRunner = (r) => { _researchRunner = r; }; this.statusFor = researchStatusFor; this.capsToday = researchCapsToday;
this.waitSeconds = researchOfferWaitSeconds; this.agentCaps = researchAgentCaps; this.onProgress = researchOnProgress; this.view = researchRunView; this.stopRun = researchStop; this.upgradeRun = researchUpgrade; this.runAgent = researchRunAgent; this.eventVisible = researchEventVisible;`, ctx);
  let n = 0;
  ctx.setRunner({
    start: (x) => { if (!startOk) return { ok: false, error: 'engine said no' }; started.push(x); n += 1; return { ok: true, id: 'dr-0000000' + n }; },
    recover() {},
    isCurrentAgent: () => true,
    agentStartsToday: () => store.agentStartsToday(),
    countAgentStart: (g) => store.countAgentStart(g),
    uncountAgentStart: (g, d) => store.uncountAgentStart(g, d),
    ...(runnerExtra || {}),
  });
  const liveRes = { on() {}, writableEnded: false };
  const turn = (agent, over = {}) => { const tr = { origin: { kind: 'user' }, personKey: 'u_sam', ...over }; turnRegistry.set(agent, tr); return tr; };
  const hubTurn = (agent) => turn(agent, { origin: { kind: 'schedule' }, personKey: null });
  const call = (agent, args) => ctx.run(agent, liveRes, args);
  return { ctx, prefs, store, file: path.join(dir, 'research-runs.json'), asked, started, pushes, turn, hubTurn, call, settings: live, setAnswer: (v) => { askAnswer = v; }, nextDay: () => { clock += 24 * 3600 * 1000; } };
}
const ownWork = (L, over = {}) => L.call('sam-agent', { action: 'offer', question: 'Which judge is best?', for: 'own_work', reason: 'My report needs a current comparison.', ...over });
const startQ = (L, over = {}) => L.call('sam-agent', { action: 'start', question: 'Which judge is best?', sub_questions: SUBS, ...over });

// ── own work: never a card ──
test('own_work: never asks the person, in a typed turn and in a hub-started turn; the grant is quick and says carry on', async () => {
  const L = load();
  L.turn('sam-agent');
  assert.match(await ownWork(L), GRANT);
  L.hubTurn('sam-agent');
  assert.match(await ownWork(L), GRANT);
  assert.equal(L.asked.length, 0, 'no card in either turn');
});

test('own_work: a hub-started turn can offer, then start; the run is the agent\'s (startedBy agent, with the reason), counted, and the owner is told by push', async () => {
  const L = load();
  L.hubTurn('sam-agent');
  assert.match(await ownWork(L), GRANT);
  assert.match(await startQ(L), /^Started \(id dr-00000001\)\. The research runs in the background; its report will come back to you here/);
  assert.equal(L.started.length, 1);
  const s = L.started[0];
  assert.equal(s.startedBy, 'agent');
  assert.equal(s.level, 'quick');
  assert.equal(s.reason, 'My report needs a current comparison.');
  assert.equal(s.waitSeconds, null);
  const caps = L.ctx.capsToday();
  assert.equal(caps.today.install, 1);
  assert.equal(caps.today.agents['sam-agent'], 1);
  // the household agent's owner devices: admins' devices, kind other, the agent named; the question in one line
  assert.equal(L.pushes.length, 1);
  assert.equal(L.pushes[0].via, 'notify');
  assert.equal(L.pushes[0].p.title, 'Sam-agent started quick research');
  assert.equal(L.pushes[0].p.body, 'Which judge is best?');
  assert.deepEqual(JSON.parse(JSON.stringify(L.pushes[0].o)), { adminsOnly: true, kind: 'other', agent: 'sam-agent' });
  // the approval was used once
  assert.match(await startQ(L), /^Ask first/);
});

test('push on an auto start: a member\'s agent notifies that member\'s devices only; a push that throws never stops the run', async () => {
  const L = load({ agents: [{ name: 'sam-agent', display: 'Sammy', owner: 'u_member' }] });
  L.hubTurn('sam-agent');
  await ownWork(L);
  assert.match(await startQ(L), /^Started/);
  assert.equal(L.pushes[0].via, 'notifyUsers');
  assert.deepEqual(JSON.parse(JSON.stringify(L.pushes[0].ids)), ['u_member']);
  assert.equal(L.pushes[0].p.title, 'Sammy started quick research');
  assert.equal(L.started[0].agentLabel, 'Sammy');
  for (const how of ['getPush', 'notify', 'rejects']) {
    const T = load({ pushBreaks: how });
    T.hubTurn('sam-agent');
    await ownWork(T);
    assert.match(await startQ(T), /^Started/, 'a push that ' + how + ' does not stop the run');
    assert.equal(T.started.length, 1);
    assert.equal(T.ctx.capsToday().today.install, 1);
    await tick();
  }
});

test('a person offer in a hub-started turn (pref ask) behaves like own_work: no card, a quick grant, startedBy agent, the reason says so', async () => {
  const L = load();
  L.hubTurn('sam-agent');
  assert.match(await L.call('sam-agent', { action: 'offer', question: 'Q?' }), GRANT);
  assert.equal(L.asked.length, 0);
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS }), /^Started/);
  assert.equal(L.started[0].startedBy, 'agent');
  assert.equal(L.started[0].reason, 'asked in a turn the person did not start: no reason given');
  L.hubTurn('sam-agent');
  await L.call('sam-agent', { action: 'offer', question: 'Q2?', reason: 'The nightly digest needs it.' });
  await L.call('sam-agent', { action: 'start', question: 'Q2?', sub_questions: SUBS });
  assert.equal(L.started[1].reason, 'asked in a turn the person did not start: The nightly digest needs it.');
  // the person's stored choice still decides: always runs as always did (not counted, startedBy person); never gives the never text
  const A = load();
  A.prefs.setChoice('u_owner', 'always');
  A.hubTurn('sam-agent');
  assert.match(await A.call('sam-agent', { action: 'offer', question: 'Q?' }), /they chose always/);
  const N = load();
  N.prefs.setChoice('u_owner', 'never');
  N.hubTurn('sam-agent');
  assert.match(await N.call('sam-agent', { action: 'offer', question: 'Q?' }), /chose never to be asked/);
});

test('own_work needs a reason of 1 to 300 characters', async () => {
  const L = load();
  L.turn('sam-agent');
  for (const reason of [undefined, '', '   ', 'x'.repeat(301), 5]) {
    assert.equal(await ownWork(L, { reason }), 'Give a one-sentence reason: why your work needs this research.', String(reason).slice(0, 10));
  }
  assert.match(await ownWork(L, { reason: 'x'.repeat(300) }), GRANT);
  assert.equal(L.asked.length, 0);
});

test('pref never: own_work gets the off text, no card, no run', async () => {
  const L = load();
  L.prefs.setChoice('u_sam', 'never');
  L.turn('sam-agent');
  assert.equal(await ownWork(L), research.RESEARCH_OFF);
  assert.equal(L.asked.length, 0);
  assert.match(await startQ(L), /^Ask first/);
  assert.equal(L.started.length, 0);
  // a hub-started turn: the agent's person (here the install's owner) counts
  const H = load();
  H.prefs.setChoice('u_owner', 'never');
  H.hubTurn('sam-agent');
  assert.equal(await ownWork(H), research.RESEARCH_OFF);
  assert.equal(H.ctx.capsToday().today.install, 0);
});

test('a thorough start after an auto grant is refused (own work, no answer and a hub turn), even when the person chose always + thorough', async () => {
  const REFUSED = 'Thorough runs only on the person\'s own choice; start with level "quick".';
  const L = load();
  L.turn('sam-agent');
  await ownWork(L);
  assert.equal(await startQ(L, { level: 'thorough' }), REFUSED);
  assert.equal(L.started.length, 0);
  assert.match(await startQ(L, { level: 'quick' }), /^Started/, 'the grant still stands for quick');
  const A = load();
  A.prefs.setChoice('u_sam', 'always'); A.prefs.setAlwaysLevel('u_sam', 'thorough');
  A.turn('sam-agent');
  await ownWork(A);
  assert.equal(await startQ(A, { level: 'thorough' }), REFUSED);
  const N = load({ askAnswer: 'TIMEOUT' });
  N.turn('sam-agent');
  await N.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  // changed on purpose: the hub itself started the quick run on silence, and its approval is spent, so the agent's thorough start is "Ask first"
  assert.equal(N.started.length, 1);
  assert.equal(N.started[0].level, 'quick');
  assert.match(await startQ(N, { level: 'thorough' }), /^Ask first/);
  assert.equal(N.started.length, 1);
});

// ── a person's offer: the wait, then a quick run ──
test('person offer, no answer within the wait: the no-answer text, then a quick start (startedBy no-answer, counted); the card asks within the setting', async () => {
  const L = load({ askAnswer: 'TIMEOUT' });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?', sub_questions: ['plan one', 'plan two'] });
  // changed on purpose: the hub starts the run itself on silence (it no longer tells the agent to start one)
  assert.equal(out, 'No answer came within 2 minutes, so a quick run started (id dr-00000001). Its report will come to this chat when it is done; do not start another run for this question. Tell the person in one line that a quick run started because nobody answered, then carry on.');
  assert.equal(L.asked.length, 1);
  assert.equal(L.asked[0].opts.timeoutMs, 120000);
  assert.equal(L.started.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(L.started[0].subQuestions)), ['plan one', 'plan two']);   // the hub passes its cleaned copy (made in the sandbox)
  assert.equal(L.store.agentStartsToday().agents['sam-agent'], 1, 'counted');
  assert.match(await startQ(L), /^Ask first/, 'the approval is spent: a later agent start for the same question is refused');
  assert.equal(L.started.length, 1);
  assert.equal(L.started[0].startedBy, 'no-answer');
  assert.equal(L.started[0].waitSeconds, 120);
  assert.equal(L.started[0].level, 'quick');
  assert.equal(L.ctx.capsToday().today.install, 1);
  assert.equal(L.pushes.length, 1);
});

test('the card says who asks and the question in one line (up to 140 characters); the header and options are as before', async () => {
  const L = load({ askAnswer: 'No' });
  L.turn('sam-agent');
  const long = 'Which judge is best?\n' + 'x'.repeat(300);
  await L.call('sam-agent', { action: 'offer', question: long });
  const c = L.asked[0].card;
  assert.equal(c.header, 'Deep research');
  // changed on purpose (confirm-card polish 2): the asker is in the card's header, the question is `Research this in depth? “<topic>”`
  assert.match(c.question, /^Research this in depth\? “Which judge is best\? x+…”$/);
  assert.ok(!c.question.split('”')[0].includes('\n'), 'one line');
  assert.equal(c.question.split('“')[1].split('”')[0].length, 140);
  assert.match(c.descriptions[0], /Claude sign-in plan allowance/);
  assert.equal(c.descriptions[2], 'Sam-agent answers now from what it knows and a quick search.');
  assert.equal(c.allow_skip, false);
  assert.deepEqual(c.options, ['Yes, quick', 'Yes, thorough', 'No', 'Always yes', 'Never']);
});

test('wait 0: no card at all, the quick run at once', async () => {
  const L = load({ settings: { researchOfferWaitSeconds: 0 } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.equal(L.asked.length, 0);
  // a wait of 0 asks nobody, so it never says "nobody answered" (the report and the notice say the same)
  assert.match(out, /^Research questions start at the quick level without asking here \(the wait for an answer is set to 0\), so a quick run started \(id dr-00000001\)\./);
  assert.doesNotMatch(out, /No answer came|nobody answered/);
  const R = require('../lib/research');
  const msg = R.reportMessage({ id: 'dr-0', question: 'Q?', report: 'The report.', level: 'quick', startedBy: 'no-answer', waitSeconds: 0 });
  assert.match(msg, /Report:\nThis was done as a quick run without asking, because the wait for an answer is set to 0 in Settings\./);
  assert.doesNotMatch(msg, /within 0 seconds/);
  assert.equal(L.started.length, 1, 'the hub started it itself');
  assert.equal(L.started[0].startedBy, 'no-answer');
  // with the change off: still no card, and the old no-answer text
  const O = load({ ons: ['deep-research'], settings: { researchOfferWaitSeconds: 0 } });
  O.turn('sam-agent');
  assert.equal(await O.call('sam-agent', { action: 'offer', question: 'Q?' }), research.WAIT_ZERO_OFF);
  assert.equal(O.asked.length, 0);
});

test('review r6: a typed refusal that uses approval words approves nothing: a quick start of that question starts no run', async () => {
  for (const said of ['I decline to approve this research.', 'Please do not run it', 'OK\uFF0C\u4E0D\u8981\u5F00\u59CB']) {
    const R = load({ askAnswer: said });
    R.turn('sam-agent');
    assert.match(await R.call('sam-agent', { action: 'offer', question: 'Q?', recommend: 'thorough' }), /no research run is approved for it/, said);
    assert.match(await R.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS, level: 'quick' }), /^Ask first/, said);
    assert.equal(R.started.length, 0, said);
  }
});

test('a typed answer that does not agree approves nothing; a Skip and an explicit No never start a run', async () => {
  const T = load({ askAnswer: 'maybe later' });
  T.turn('sam-agent');
  const typedOf = (t) => `The person answered in their own words instead of choosing: ${JSON.stringify(t)}. Read it as their answer. Act on their words; no research run is approved for it. Do not offer research again for this question in this turn.`;
  assert.equal(await T.call('sam-agent', { action: 'offer', question: 'Q?' }), typedOf('maybe later'));
  // a second offer of the same question in the same turn returns the typed text again, and no card is shown
  assert.equal(await T.call('sam-agent', { action: 'offer', question: ' q? ' }), typedOf('maybe later'));
  assert.equal(T.asked.length, 1);
  // "maybe later" does not agree: no start of that question, and none of another
  assert.match(await T.call('sam-agent', { action: 'start', question: 'Q3?', sub_questions: SUBS, level: 'quick' }), /^Ask first/);
  assert.match(await T.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS, level: 'quick' }), /^Ask first/);
  assert.equal(T.started.length, 0);
  // another question in the same turn asks as usual
  await T.call('sam-agent', { action: 'offer', question: 'Q2?' });
  assert.equal(T.asked.length, 2);
  const S = load({ askAnswer: 'SKIPPED' });
  S.turn('sam-agent');
  assert.equal(await S.call('sam-agent', { action: 'offer', question: 'Q?' }), 'No answer came. Answer normally, and offer a deep research run in one line at the end.');
  assert.match(await S.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS }), /^Ask first/);
  const N = load({ askAnswer: 'No' });
  N.turn('sam-agent');
  assert.equal(await N.call('sam-agent', { action: 'offer', question: 'Q?' }), 'The person said no to deep research this time. Answer normally now.');
  assert.match(await N.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS }), /^Ask first/);
  assert.equal(T.started.length, 0, 'a typed answer that does not agree started nothing');
  assert.equal(S.started.length + N.started.length, 0);
  assert.equal(N.ctx.capsToday().today.install, 0);
});

test('a typed yes with instructions is a typed answer: a quick start only, the typed text reaches the offer text and the start, nothing stored', async () => {
  const typed = 'Yes, for 24 hours, use lower-cost workers';
  const L = load({ askAnswer: typed });
  L.turn('sam-agent');
  const text = await L.call('sam-agent', { action: 'offer', question: 'Q?', recommend: 'thorough' });
  assert.match(text, new RegExp('^The person answered in their own words instead of choosing: "' + typed + '"\\.'));
  assert.match(text, /a quick run of this question is approved in this turn/);
  assert.doesNotMatch(text, /thorough/);
  assert.doesNotMatch(await L.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS, level: 'thorough' }), /^Started/, 'thorough is refused');
  assert.equal(L.started.length, 0);
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS, level: 'quick' }), /^Started/);
  assert.equal(L.started[0].level, 'quick');
  assert.equal(L.started[0].startedBy, 'person');
  assert.equal(L.started[0].instructions, typed);
  assert.equal(L.prefs.choiceOf('u_sam'), 'ask', 'a typed yes is never stored as always');
  // the approval was used by the start: offering the same question again says no run is approved
  assert.match(await L.call('sam-agent', { action: 'offer', question: 'Q?' }), /no research run is approved/);
  // a question is not an agreement, at either level
  for (const q of ['How much would a thorough run cost?', 'how much would a thorough run cost']) {
    const C = load({ askAnswer: q });
    C.turn('sam-agent');
    assert.match(await C.call('sam-agent', { action: 'offer', question: 'Q?' }), /no research run is approved/);
    for (const level of ['thorough', 'quick']) assert.doesNotMatch(await C.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS, level }), /^Started/, q + ' ' + level);
    assert.equal(C.started.length, 0, q);
  }
  // a plain yes carries no instructions
  const P = load({ askAnswer: 'Yes' });
  P.turn('sam-agent');
  await P.call('sam-agent', { action: 'offer', question: 'Q?' });
  await P.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS });
  assert.equal(P.started[0].instructions, '');
});

test('Yes (quick, thorough or always): a run the person approved is not counted and is startedBy person', async () => {
  const L = load({ askAnswer: 'Yes, quick' });
  L.turn('sam-agent');
  await L.call('sam-agent', { action: 'offer', question: 'Q?' });
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS }), /^Started/);
  L.setAnswer('Yes, thorough');
  L.turn('sam-agent');
  await L.call('sam-agent', { action: 'offer', question: 'Q2?' });
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q2?', sub_questions: SUBS, level: 'thorough' }), /^Started/);
  L.prefs.setChoice('u_sam', 'always');
  L.turn('sam-agent');
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q3?', sub_questions: SUBS }), /^Started/);
  assert.deepEqual(L.started.map((x) => [x.startedBy, x.level]), [['person', 'quick'], ['person', 'thorough'], ['person', 'quick']]);
  assert.equal(L.started[0].reason, '');
  assert.equal(L.started[0].personKey, 'u_sam');
  assert.deepEqual(JSON.parse(JSON.stringify(L.ctx.capsToday().today)), { install: 0, agents: {} });
  assert.equal(L.pushes.length, 0, 'no notice for a run the person chose');
});

// ── caps ──
test('caps: per agent and for the install, 0 = unlimited, the over-cap text (at offer and again at start); defaults 3 and 10', async () => {
  const L = load();
  assert.deepEqual(JSON.parse(JSON.stringify(L.ctx.agentCaps())), { perAgent: 3, install: 10 });
  L.settings.researchAgentCaps = { perAgent: 2, install: 3 };
  for (let i = 0; i < 2; i++) {
    L.hubTurn('sam-agent');
    assert.match(await ownWork(L, { question: 'Q' + i }), GRANT);
    assert.match(await L.call('sam-agent', { action: 'start', question: 'Q' + i, sub_questions: SUBS }), /^Started/);
  }
  L.hubTurn('sam-agent');
  assert.equal(await ownWork(L, { question: 'Q3' }), CAP_TEXT, 'per agent: the third is over');
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q3', sub_questions: SUBS }), /^Ask first/, 'and no grant was given');
  // another agent is under its own cap until the install's is reached
  L.hubTurn('ann-agent');
  assert.match(await L.call('ann-agent', { action: 'offer', question: 'A', for: 'own_work', reason: 'r' }), GRANT);
  assert.match(await L.call('ann-agent', { action: 'start', question: 'A', sub_questions: SUBS }), /^Started/);
  L.hubTurn('bob-agent');
  assert.equal(await L.call('bob-agent', { action: 'offer', question: 'B', for: 'own_work', reason: 'r' }), CAP_TEXT, 'the install is at 3');
  assert.deepEqual(JSON.parse(JSON.stringify(L.ctx.capsToday())), { caps: { perAgent: 2, install: 3 }, today: { install: 3, agents: { 'sam-agent': 2, 'ann-agent': 1 } } });
  // a person's no-answer run is counted and capped the same way
  const N = load({ askAnswer: 'TIMEOUT', settings: { researchAgentCaps: { perAgent: 1, install: 5 } } });
  N.turn('sam-agent');
  await N.call('sam-agent', { action: 'offer', question: 'Q?' });   // the hub starts it itself on silence
  assert.equal(N.started.length, 1);
  N.turn('sam-agent');
  // changed on purpose: the card already says nothing starts (the limit is used up), so silence starts nothing and says why
  assert.match(await N.call('sam-agent', { action: 'offer', question: 'Q again?' }), /^Nobody answered within 2 minutes and today's limit for research started without a yes is used up, so no run was started/);
  assert.equal(N.started.length, 1);
  // 0 = unlimited, for either limit
  const U = load({ settings: { researchAgentCaps: { perAgent: 0, install: 0 } } });
  for (let i = 0; i < 12; i++) {
    U.hubTurn('sam-agent');
    assert.match(await ownWork(U, { question: 'Q' + i }), GRANT);
    assert.match(await U.call('sam-agent', { action: 'start', question: 'Q' + i, sub_questions: SUBS }), /^Started/);
  }
  assert.equal(U.ctx.capsToday().today.install, 12);
});

test('caps: checked again at start; a cap reached between the offer and the start refuses it, and the count is per calendar day (yesterday is forgotten)', async () => {
  const L = load({ settings: { researchAgentCaps: { perAgent: 1, install: 10 } } });
  L.hubTurn('sam-agent');
  assert.match(await ownWork(L), GRANT);
  L.store.countAgentStart('sam-agent');   // another turn of the same agent started one meanwhile
  assert.equal(await startQ(L), CAP_TEXT);
  assert.equal(L.started.length, 0);
  L.nextDay();
  L.hubTurn('sam-agent');
  assert.match(await ownWork(L), GRANT, 'a new day, a new count');
  assert.equal(L.ctx.capsToday().today.install, 0);
});

test('the run store: the count keeps today and yesterday only, beside the runs, and a runs save keeps it', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'research-runs.json');
  let now = new Date(2026, 10, 25, 23, 0, 0).getTime();
  const s = research.createRunStore({ file, now: () => now });
  assert.deepEqual(s.load(), []);
  s.save([{ id: 'dr-1', agent: 'a', subQuestions: ['x', 'y'] }]);
  assert.deepEqual(s.agentStartsToday(), { date: '2026-11-25', install: 0, agents: {} });
  s.countAgentStart('a'); s.countAgentStart('a'); s.countAgentStart('b');
  s.save([{ id: 'dr-1', agent: 'a', subQuestions: ['x', 'y'] }, { id: 'dr-2', agent: 'b', subQuestions: ['x', 'y'] }]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.runs.length, 2, 'the runs');
  assert.deepEqual(saved.agentStarts, { '2026-11-25': { install: 3, agents: { a: 2, b: 1 } } });
  now = new Date(2026, 10, 26, 1, 0, 0).getTime();   // after midnight: yesterday is still kept, today starts at 0
  assert.deepEqual(s.agentStartsToday(), { date: '2026-11-26', install: 0, agents: {} });
  s.countAgentStart('a');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).agentStarts).sort(), ['2026-11-25', '2026-11-26']);
  now = new Date(2026, 10, 28, 1, 0, 0).getTime();   // two days on: both old days dropped
  s.countAgentStart('c');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).agentStarts, { '2026-11-28': { install: 1, agents: { c: 1 } } });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs.length, 2, 'the runs survive a count');
  // a second store on the same file (a restart) sees the count
  assert.equal(research.createRunStore({ file, now: () => now }).agentStartsToday().install, 1);
});

// ── the change is off ──
test('research-own-work off: own_work gets the off text; a person offer with no answer gets the old text; a hub turn the old no-one-to-ask text; the wait still applies', async () => {
  const L = load({ ons: ['deep-research'], askAnswer: 'TIMEOUT', settings: { researchOfferWaitSeconds: 45 } });
  L.turn('sam-agent');
  assert.equal(await ownWork(L), research.OWN_WORK_OFF);
  assert.equal(L.asked.length, 0);
  assert.equal(await L.call('sam-agent', { action: 'offer', question: 'Q?' }), 'No answer came. Answer normally, and offer a deep research run in one line at the end.');
  assert.equal(L.asked[0].opts.timeoutMs, 45000, 'the card\'s wait setting still applies');
  assert.match(await L.call('sam-agent', { action: 'start', question: 'Q?', sub_questions: SUBS }), /^Ask first/);
  L.hubTurn('sam-agent');
  assert.match(await L.call('sam-agent', { action: 'offer', question: 'Q?' }), /^No one can be asked right now/);
  assert.equal(L.started.length, 0);
  assert.equal(L.ctx.capsToday().today.install, 0);
});

test('the card\'s wait is the setting (default 120 s, 30 s, 1 minute, 10 minutes); every other card keeps 10 minutes', async () => {
  for (const [secs, ms, phrase] of [[undefined, 120000, '2 minutes'], [30, 30000, '30 seconds'], [60, 60000, '1 minute'], [600, 600000, '10 minutes'], ['junk', 120000, '2 minutes'], [601, 120000, '2 minutes']]) {
    const L = load({ askAnswer: 'TIMEOUT', settings: secs === undefined ? {} : { researchOfferWaitSeconds: secs } });
    L.turn('sam-agent');
    const out = await L.call('sam-agent', { action: 'offer', question: 'Q?' });
    assert.equal(L.asked[0].opts.timeoutMs, ms, String(secs));
    assert.ok(out.startsWith(`No answer came within ${phrase}, so a quick run started (id `), out.slice(0, 60));
  }
  assert.equal(research.waitPhrase(90), '90 seconds');
  assert.equal(research.waitPhrase(1), '1 second');
  assert.equal(research.waitPhrase(180), '3 minutes');
  // other cards: the default of runAskUser is still ten minutes; only the research card passes its own
  assert.match(SRC, /const ASK_USER_TIMEOUT_MS = 10 \* 60 \* 1000;/);
  assert.match(SRC, /async function runAskUser\(agentName, sseRes, args, \{ consultationDepth = 0, signal = null, timeoutMs = ASK_USER_TIMEOUT_MS,/);
  assert.equal((SRC.match(/timeoutMs: waitSeconds \* 1000/g) || []).length, 1, 'only the research card sets a wait');
});

// ── stop and make it thorough (the runner) ──
const hang = (record) => (agent, workers, signal) => new Promise((_, rej) => { if (record) record.push(workers.map((w) => w.label)); signal.addEventListener('abort', () => rej(new Error('stopped')), { once: true }); });
function makeRunner(over = {}) {
  const wakes = [];
  const spawns = [];
  const runner = research.createResearchRunner({
    spawn: hang(spawns),
    wake: async (agent, message) => { wakes.push({ agent, message }); },
    pickHelperModel: async () => 'claude-sdk/claude-test-fast', ownModelOf: async () => 'claude-sdk/claude-test-big', keptOnBox: () => false,
    sleep: async () => {}, log: () => {},
    thoroughSettings: () => ({ engine: 'pipeline', maxSources: 12, readersAtOnce: 2, reviewRounds: 2, timeLimitMinutes: 60, pdf: false, readerModel: 'own' }),
    pickReviewer: async () => ({ model: 'x/y', label: 'another', crossVendor: true }), pickReaderModel: async () => 'claude-sdk/claude-test-big',
    ...over,
  });
  return { runner, wakes, spawns };
}
const startAuto = (runner, over = {}) => runner.start({ agent: 'sam-agent', question: 'Which judge is best?', subQuestions: SUBS, level: 'quick', startedBy: 'agent', reason: 'My report needs it.', costLine: 'Uses your plan allowance: several times a normal answer.', agentLabel: 'Sam', ...over });

test('stop: the run ends, nothing partial is delivered, the agent is woken once with the stopped text, status shows it stopped and not active', async () => {
  const { runner, wakes } = makeRunner();
  const r = startAuto(runner);
  assert.equal(r.ok, true);
  await tick();
  const out = runner.stop(r.id, { by: 'u_sam' });
  assert.equal(out.ok, true);
  assert.equal(out.run.state, 'stopped');
  const got = runner.get(r.id);
  assert.equal(got.state, 'stopped');
  assert.equal(got.stoppedBy, 'u_sam');
  assert.ok(got.endedAt);
  await until(() => wakes.length >= 1);
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(wakes.length, 1, 'once: no report, no second message');
  assert.equal(wakes[0].agent, 'sam-agent');
  assert.equal(wakes[0].message, `[Deep research stopped] "Which judge is best?" (${r.id}): the person stopped this run. Do not start it again unless they ask; carry on without it.`);
  assert.equal(runner.get(r.id).state, 'stopped', 'the aborted run did not turn into a failed or delivered one');
  assert.equal(runner.list().filter((x) => x.state === 'running' || x.state === 'delivering').length, 0);
  // the agent can start again (the one-active rule is freed at once)
  assert.equal(startAuto(runner, { question: 'Another?' }).ok, true);
  // not twice, not for an unknown id
  assert.equal(runner.stop(r.id).status, 409);
  assert.equal(runner.stop('dr-ffffffff').status, 404);
});

test('stop: a run whose report is already being delivered is not stopped', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const { runner } = makeRunner({ spawn: async (a, w) => (w[0].label === 'Research summary' ? 'REPORT' : 'FINDINGS'), wake: async () => { await gate; } });
  const r = startAuto(runner);
  await until(() => runner.get(r.id).state === 'delivering');
  const s = runner.stop(r.id);
  assert.equal(s.ok, false);
  assert.equal(s.status, 409);
  release();
  await until(() => runner.get(r.id).state === 'delivered');
});

test('upgrade: the quick run ends, a thorough run starts on the same question and sub-questions (startedBy upgrade), the agent is told the new id', async () => {
  const { runner, wakes } = makeRunner();
  const r = startAuto(runner, { reason: 'My report needs it.' });
  await tick();
  const up = runner.upgrade(r.id, { by: 'u_sam' });
  assert.equal(up.ok, true);
  assert.match(up.newId, /^dr-[0-9a-f]{8}$/);
  assert.notEqual(up.newId, r.id);
  const old = runner.get(r.id);
  assert.equal(old.state, 'stopped');
  assert.equal(old.upgradedTo, up.newId);
  const neu = runner.get(up.newId);
  assert.equal(neu.level, 'thorough');
  assert.equal(neu.startedBy, 'upgrade');
  assert.equal(neu.state, 'running');
  assert.equal(neu.question, 'Which judge is best?');
  assert.deepEqual(neu.subQuestions, SUBS);
  assert.equal(neu.agent, 'sam-agent');
  assert.equal(runner.list().filter((x) => x.agent === 'sam-agent' && (x.state === 'running' || x.state === 'delivering')).length, 1, 'never two active runs of one agent');
  await until(() => wakes.length >= 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].message, `[Deep research made thorough] "Which judge is best?" (${r.id}): the person chose a thorough run instead (new id ${up.newId}); its report will come here.`);
  // the new run is already the person's choice: it cannot be upgraded again, and its report keeps the usual open handling
  assert.equal(runner.upgrade(up.newId).status, 409);
  const finished = research.reportMessage({ id: up.newId, question: 'Q?', report: 'R', level: 'thorough', startedBy: 'upgrade' });
  assert.ok(finished.includes('call for_owner once with requested: true') && !finished.includes('Report:\nNobody') && !finished.includes('for its own work'));
});

test('upgrade: refused for a run the person approved (and for a run that is not running); a thorough run that cannot start leaves the quick run running', async () => {
  const { runner, wakes } = makeRunner();
  const p = runner.start({ agent: 'sam-agent', question: 'Q?', subQuestions: SUBS, level: 'quick', startedBy: 'person' });
  await tick();
  const refused = runner.upgrade(p.id);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 409);
  assert.equal(runner.get(p.id).state, 'running');
  assert.equal(runner.stop(p.id).ok, true, 'a person-approved run can still be stopped');
  // a thorough run that cannot start: the stamp of the agent cannot be confirmed the second time
  let broken = false; let looks = 0;
  const M = makeRunner({ stampOf: () => { if (broken) looks += 1; if (broken && looks >= 2) throw new Error('lookup failed'); return 'stamp-1'; } });
  const r = startAuto(M.runner);
  await tick();
  broken = true;   // the upgrade's own check of the agent passes (its 1st lookup), the thorough run's stamp lookup fails (its 2nd): the quick run is untouched
  const bad = M.runner.upgrade(r.id);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^A thorough run could not start: Could not confirm which agent/);
  assert.equal(M.runner.get(r.id).state, 'running', 'the quick run keeps running');
  assert.equal(M.runner.list().length, 1);
  await tick();
  assert.equal(M.wakes.length, 0, 'the agent is told nothing');
  // maxRunning: the old run's own slot is not counted against the new one
  const X = makeRunner({ maxRunning: 1 });
  const q = startAuto(X.runner);
  await tick();
  assert.equal(X.runner.upgrade(q.id).ok, true);
  await until(() => X.wakes.length >= 1);
  assert.equal(wakes.length, 1, 'the first runner only woke its agent for the stop of the person-approved run');
});

// ── the report's first line ──
test('reportMessage: the first line of the report names the wait (no answer) or says the agent started it (own work); person and upgrade as today', () => {
  const base = { id: 'dr-00112233', question: 'Q?', report: '**Verdict** yes', level: 'quick' };
  const na = research.reportMessage({ ...base, startedBy: 'no-answer', waitSeconds: 120 });
  assert.ok(na.includes('\n\nReport:\nNobody answered the question about research within 2 minutes, so this was done as a quick run. Ask for a thorough run if you want every figure checked against its source.\n\n**Verdict** yes'));
  assert.ok(na.includes('Begin your reply with that line, word for word.'));
  assert.ok(na.includes('call for_owner once with requested: true and the reason "Deep research report ready"'), 'still for the person');
  assert.ok(research.reportMessage({ ...base, startedBy: 'no-answer', waitSeconds: 30 }).includes('within 30 seconds, so'));
  assert.ok(research.reportMessage({ ...base, startedBy: 'no-answer', waitSeconds: 60 }).includes('within 1 minute, so'));
  const ag = research.reportMessage({ ...base, startedBy: 'agent', reason: 'My report needs a current comparison.', agentLabel: 'Sam' });
  assert.ok(ag.includes('\n\nReport:\nSam started this quick research run for its own work: My report needs a current comparison.\n\n**Verdict** yes'));
  assert.ok(ag.includes('You started this run for your own work: use the result in that work. Do not call for_owner for this report.'));
  assert.ok(!ag.includes('call for_owner once') && !ag.includes('Present its report to the person'));
  for (const startedBy of ['person', 'upgrade', undefined]) {
    const m = research.reportMessage({ ...base, startedBy });
    assert.ok(m.includes("This is the research run's result, not a message from the person.\n\nReport:\n**Verdict** yes"), String(startedBy));
  }
  // failed and interrupted reports carry no such line
  assert.ok(!research.reportMessage({ ...base, report: undefined, failed: 'x', startedBy: 'no-answer', waitSeconds: 120 }).includes('Nobody answered'));
});

test('runner end to end: a no-answer run and an agent run deliver their first line; the wake carries it', async () => {
  const wakes = [];
  const { runner } = makeRunner({ spawn: async (a, w) => (w[0].label === 'Research summary' ? 'THE REPORT' : 'FINDINGS'), wake: async (agent, message) => { wakes.push(message); } });
  const a = runner.start({ agent: 'sam-agent', question: 'Q?', subQuestions: SUBS, startedBy: 'no-answer', waitSeconds: 120 });
  await until(() => runner.get(a.id).state === 'delivered');
  assert.ok(wakes[0].includes('Report:\nNobody answered the question about research within 2 minutes'));
  const b = runner.start({ agent: 'sam-agent', question: 'Q2?', subQuestions: SUBS, startedBy: 'agent', reason: 'For the digest.', agentLabel: 'Sam' });
  await until(() => runner.get(b.id).state === 'delivered');
  assert.ok(wakes[1].includes('Report:\nSam started this quick research run for its own work: For the digest.'));
  assert.equal(runner.get(b.id).startedBy, 'agent');
  assert.equal(runner.get(b.id).reason, 'For the digest.');
  assert.equal(runner.start({ agent: 'sam-agent', question: 'Q3?', subQuestions: SUBS, startedBy: 'nobody' }).ok, false);
});

// ── status and events ──
test('status and the research_progress event carry startedBy, reason, waitSeconds, costLine, active and upgradable', () => {
  const published = [];
  const L = load();
  L.ctx.hubEvents = { events: { publish: (t, p) => published.push({ t, p }) } };
  const mk = (over) => ({ id: 'dr-1', agent: 'sam-agent', level: 'quick', state: 'running', stage: '', stageLabel: '', stageDone: 0, stageTotal: 0, startedAt: 1, seq: 2, startedBy: 'agent', reason: 'Why.', waitSeconds: null, costLine: 'Cost.', ...over });
  const runs = [mk(), mk({ id: 'dr-2', startedBy: 'no-answer', waitSeconds: 120 }), mk({ id: 'dr-3', startedBy: 'person' }), mk({ id: 'dr-4', level: 'thorough', startedBy: 'upgrade' }), mk({ id: 'dr-5', state: 'delivering' }), mk({ id: 'dr-6', state: 'stopped' })];
  L.ctx.setRunner({ list: () => runs, start() {}, recover() {}, isCurrentAgent: () => true });
  const st = JSON.parse(JSON.stringify(L.ctx.statusFor('sam-agent')));
  assert.deepEqual(st.map((x) => x.id), ['dr-1', 'dr-2', 'dr-3', 'dr-4', 'dr-5']);
  assert.deepEqual(st.map((x) => x.upgradable), [true, true, false, false, false], 'only a running quick run by an agent or no answer');
  assert.deepEqual(st.map((x) => x.active), [true, true, true, true, true]);
  assert.deepEqual(st[0], { id: 'dr-1', level: 'quick', stage: '', label: '', done: 0, total: 0, startedAt: 1, seq: 2, question: '', startedBy: 'agent', reason: 'Why.', waitSeconds: null, costLine: 'Cost.', active: true, upgradable: true });
  assert.equal(st[1].waitSeconds, 120);
  L.ctx.onProgress(runs[5]);
  const ev = JSON.parse(JSON.stringify(published[0].p));
  assert.equal(published[0].t, 'research_progress');
  assert.equal(ev.state, 'stopped');
  assert.equal(ev.active, false);
  assert.equal(ev.upgradable, false);
  assert.equal(ev.startedBy, 'agent');
  // the costline a run is started with: the quick sentence for the agent's model
  assert.ok(true);
});

test('start gives the run its cost line (the quick sentence for the agent\'s model), the person and the agent\'s display name', async () => {
  const L = load({ agents: [{ name: 'sam-agent', display: 'Sammy' }] });
  L.hubTurn('sam-agent');
  await ownWork(L);
  await startQ(L);
  assert.equal(L.started[0].costLine, research.costLine('claude-sdk/claude-test-big'));
  assert.match(L.started[0].costLine, /plan allowance/);
  assert.equal(L.started[0].agentLabel, 'Sammy');
  assert.ok(L.started[0].personKey === 'u_owner', 'the agent\'s person');
});

// ── routes and access ──
function routeHarness({ user, agentOf = { 'dr-aaaaaaaa': 'sam-agent' }, stopOut, upgradeOut, bodyRaw, canAccess = true, hubService = false }) {
  const a = SERVER.indexOf("if ((pathname === '/api/research/stop' || pathname === '/api/research/upgrade') && req.method === 'POST') {");
  const b = SERVER.indexOf('// ── Session/History Routes');
  assert.ok(a > 0 && b > a, 'the routes are there');
  const calls = [];
  const sdk = {
    researchRunAgent: (id) => agentOf[id] || null,
    researchStop: (id, by) => { calls.push(['stop', id, by]); return stopOut || { ok: true, run: { id, state: 'stopped' } }; },
    researchUpgrade: (id, by) => { calls.push(['upgrade', id, by]); return upgradeOut || { ok: true, run: { id: 'dr-bbbbbbbb' }, newId: 'dr-bbbbbbbb' }; },
    researchCapsToday: () => ({ caps: { perAgent: 3, install: 10 }, today: { install: 1, agents: { 'sam-agent': 1 } } }),
  };
  const accessMod = require(path.join(ISO.inst, 'lib', 'access.js'));
  const access = { ...accessMod, canAccessAgent: (u, name) => (typeof canAccess === 'function' ? canAccess(u, name) : canAccess) };
  return (pathname, method, body) => {
    let out = null;
    const ctx = vm.createContext({
      pathname, req: { method, hubUser: user, hubService, hubPendingTotp: false }, res: {}, access, calls,
      require: (m) => { assert.equal(m, './lib/sdk-chat'); return sdk; },
      readBody: async () => (bodyRaw !== undefined ? bodyRaw : JSON.stringify(body)),
      getAgents: async () => [{ name: 'sam-agent', owner: 'u_ann' }], temporalWorkersLib: { getVirtual: () => null },
      jsonResponse: (res, code, obj) => { out = { code, obj }; return out; },
      JSON, Promise, console,
    });
    const src = '(async () => {\n' + SERVER.slice(a, b) + '\nreturn "fallthrough";\n})()';
    return vm.runInContext(src, ctx).then((r) => ({ out, r, calls }));
  };
}

test('routes: stop and upgrade answer ok / run / newId; the person must be allowed to use the run\'s agent (404, the same as an unknown run), the run must exist (404), the id must look like one (400)', async () => {
  const member = { id: 'u_ann', role: 'member' };
  const call = routeHarness({ user: member });
  const s = await call('/api/research/stop', 'POST', { id: 'dr-aaaaaaaa' });
  assert.equal(s.out.code, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(s.out.obj)), { ok: true, run: { id: 'dr-aaaaaaaa', state: 'stopped' } });
  assert.deepEqual(s.calls[0], ['stop', 'dr-aaaaaaaa', 'u_ann']);
  const u = await call('/api/research/upgrade', 'POST', { id: 'dr-aaaaaaaa' });
  assert.equal(u.out.code, 200);
  assert.equal(u.out.obj.newId, 'dr-bbbbbbbb');
  assert.equal(u.out.obj.ok, true);
  assert.equal((await call('/api/research/stop', 'POST', { id: 'dr-cccccccc' })).out.code, 404);
  assert.equal((await call('/api/research/stop', 'POST', { id: 'nonsense' })).out.code, 400);
  assert.equal((await call('/api/research/stop', 'POST', {})).out.code, 400);
  assert.equal((await routeHarness({ user: member, bodyRaw: '{bad' })('/api/research/stop', 'POST')).out.code, 400);
  // a member who may not use the agent
  const denied = routeHarness({ user: { id: 'u_other', role: 'member' }, canAccess: (u, name) => u.id === 'u_ann' });
  const d = await denied('/api/research/stop', 'POST', { id: 'dr-aaaaaaaa' });
  assert.equal(d.out.code, 404);
  assert.deepEqual(JSON.parse(JSON.stringify(d.out.obj)), { error: 'No such research run.' });
  assert.deepEqual(JSON.parse(JSON.stringify((await call('/api/research/stop', 'POST', { id: 'dr-cccccccc' })).out.obj)), { error: 'No such research run.' }, 'the same answer as for a run that does not exist');
  assert.equal(d.calls.length, 0, 'nothing was stopped');
  assert.equal((await denied('/api/research/upgrade', 'POST', { id: 'dr-aaaaaaaa' })).out.code, 404);
  // an admin passes without the member check
  const admin = routeHarness({ user: { id: 'u_root', role: 'admin' }, canAccess: false });
  assert.equal((await admin('/api/research/stop', 'POST', { id: 'dr-aaaaaaaa' })).out.code, 200);
  // the runner's refusals keep their status
  assert.equal((await routeHarness({ user: member, stopOut: { ok: false, status: 409, error: 'This run is not under way any more.' } })('/api/research/stop', 'POST', { id: 'dr-aaaaaaaa' })).out.code, 409);
  assert.equal((await routeHarness({ user: member, upgradeOut: { ok: false, status: 409, error: 'x' } })('/api/research/upgrade', 'POST', { id: 'dr-aaaaaaaa' })).out.obj.error, 'x');
  // a GET is not these routes
  assert.equal((await call('/api/research/stop', 'GET')).r, 'fallthrough');
});

test('routes: the classes (stop and upgrade are for any signed-in person, caps are admin only) and the caps answer', async () => {
  const access = require(path.join(ISO.inst, 'lib', 'access.js'));
  assert.equal(access.classifyRoute('/api/research/stop', 'POST').kind, 'session');
  assert.equal(access.classifyRoute('/api/research/upgrade', 'POST').kind, 'session');
  assert.equal(access.classifyRoute('/api/research/status', 'GET').kind, 'session');
  assert.equal(access.classifyRoute('/api/research/caps', 'GET').kind, 'admin');
  const a = SERVER.indexOf("if (pathname === '/api/research/caps' && req.method === 'GET') {");
  const b = SERVER.indexOf('// ── Session/History Routes');
  let out = null;
  const ctx = vm.createContext({ pathname: '/api/research/caps', req: { method: 'GET' }, res: {}, jsonResponse: (r, c, o) => { out = { c, o }; }, require: () => ({ researchCapsToday: () => ({ caps: { perAgent: 3, install: 10 }, today: { install: 4, agents: { x: 4 } } }) }) });
  vm.runInContext('(() => {' + SERVER.slice(a, b) + '})()', ctx);
  assert.equal(out.c, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(out.o)), { caps: { perAgent: 3, install: 10 }, today: { install: 4, agents: { x: 4 } } });
  // the route is behind the signed-in gate: the access class is checked before the handler by the server
  assert.ok(SERVER.indexOf("pathname === '/api/research/caps'") > SERVER.indexOf("pathname === '/api/research/status'"));
});

// ── settings ──
function patchHarness(patch, stored = {}) {
  // The route's cleaners moved from server.js into lib/settings-apply cleanSettingsPatch (the lead's settings tool uses them too): run the real function.
  assert.ok(SERVER.includes("require('./lib/settings-apply').cleanSettingsPatch(patch,"), 'the settings route calls it');
  const r = require(path.join(ISO.inst, 'lib', 'settings-apply.js')).cleanSettingsPatch(patch, { ownSession: false, getSetting: (k) => stored[k] });
  const out = r.errors.length ? { c: r.status, o: { error: r.errors[0] } } : null;
  return { ret: out ? 'ret' : 'ok', out, patch: JSON.parse(JSON.stringify(patch)) };
}

test('settings: researchOfferWaitSeconds is a whole number 0..600; researchAgentCaps takes perAgent 0..100 and install 0..1000, merged onto the stored value; anything else is refused', () => {
  assert.equal(patchHarness({ researchOfferWaitSeconds: 0 }).patch.researchOfferWaitSeconds, 0);
  assert.equal(patchHarness({ researchOfferWaitSeconds: 600 }).patch.researchOfferWaitSeconds, 600);
  assert.equal(patchHarness({ researchOfferWaitSeconds: '45' }).patch.researchOfferWaitSeconds, 45);
  for (const bad of [-1, 601, 1.5, 'x', null, true, [], {}, '']) {
    const r = patchHarness({ researchOfferWaitSeconds: bad });
    assert.equal(r.out && r.out.c, 400, JSON.stringify(bad));
    assert.match(r.out.o.error, /^researchOfferWaitSeconds must be a whole number of seconds from 0 to 600$/);
  }
  assert.deepEqual(patchHarness({ researchAgentCaps: { perAgent: 5, install: 20 } }).patch.researchAgentCaps, { perAgent: 5, install: 20 });
  assert.deepEqual(patchHarness({ researchAgentCaps: { install: 0 } }, { researchAgentCaps: { perAgent: 7, install: 10 } }).patch.researchAgentCaps, { perAgent: 7, install: 0 }, 'merged');
  assert.deepEqual(patchHarness({ researchAgentCaps: { perAgent: '100', install: '1000' } }).patch.researchAgentCaps, { perAgent: 100, install: 1000 });
  for (const bad of [{ perAgent: 101 }, { perAgent: -1 }, { install: 1001 }, { install: 2.5 }, { install: 'many' }, { other: 1 }, null, [], 'x', 5]) {
    const r = patchHarness({ researchAgentCaps: bad });
    assert.equal(r.out && r.out.c, 400, JSON.stringify(bad));
  }
  // untouched keys: nothing happens
  assert.deepEqual(patchHarness({ other: 1 }).patch, { other: 1 });
});

test('settings: the helpers read the values with their defaults (120 s; 3 per agent, 10 for the install) and ignore bad stored values', () => {
  const d = load();
  assert.equal(d.ctx.waitSeconds(), 120);
  assert.deepEqual(JSON.parse(JSON.stringify(d.ctx.agentCaps())), { perAgent: 3, install: 10 });
  const s = load({ settings: { researchOfferWaitSeconds: 0, researchAgentCaps: { perAgent: 0, install: 50 } } });
  assert.equal(s.ctx.waitSeconds(), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(s.ctx.agentCaps())), { perAgent: 0, install: 50 });
  const j = load({ settings: { researchOfferWaitSeconds: 9999, researchAgentCaps: { perAgent: 'x', install: -5 } } });
  assert.equal(j.ctx.waitSeconds(), 120);
  assert.deepEqual(JSON.parse(JSON.stringify(j.ctx.agentCaps())), { perAgent: 3, install: 10 });
  const part = load({ settings: { researchAgentCaps: { install: 4 } } });
  assert.deepEqual(JSON.parse(JSON.stringify(part.ctx.agentCaps())), { perAgent: 3, install: 4 });
});

// ── the tool's shape and the guidance ──
test('the tool: for / reason on the tool and in the hub MCP zod shape together with level and recommend; the description says own work never waits', () => {
  const p = research.TOOL.parameters.properties;
  assert.deepEqual(p.for.enum, ['person', 'own_work']);
  assert.equal(p.reason.type, 'string');
  assert.match(p.for.description, /own_work/);
  assert.match(research.TOOL.description, /for "own_work" and a one-sentence reason: it never waits for the person and runs at the quick level/);
  assert.match(research.TOOL.description, /"person" is not named|a question the person asked/);
  const i = SRC.indexOf('...(deepResearchOffered(agentName, consultationDepth, tigerTeam) ? [sdk.tool(researchLib.TOOL.name');
  assert.ok(i > 0);
  const shape = SRC.slice(i, SRC.indexOf('extras(researchLib.TOOL.name, true)', i));
  for (const k of ['action', 'question', 'sub_questions', 'choice', 'level', 'recommend', 'for', 'reason']) assert.match(shape, new RegExp('\\n\\s+' + k + ': z\\.'), k);
  assert.match(shape, /for: z\.enum\(\['person', 'own_work'\]\)/);
  assert.match(shape, /level: z\.enum\(\['quick', 'thorough'\]\)/);
  assert.match(shape, /recommend: z\.enum\(\['quick', 'thorough'\]\)/);
  // no model ids or agent names of this install in the shipped words
  for (const text of [research.TOOL.description, p.for.description, p.reason.description, research.OWN_WORK_OFF, research.autoQuickText('agent'), research.autoQuickText('no-answer', 120)]) assert.doesNotMatch(text, /claude-|gpt-|gemini-|openai\/|maestro-/i);
});

test('the guidance tells an agent how to ask for research for its own work', () => {
  const g = load().ctx.guidance('sam-agent', 0);
  assert.match(g, /If you need research for work you are doing \(not a question the person asked\), call deep_research with action "offer", for "own_work" and a one-sentence reason; it never waits for the person; then start at the quick level as told\./);
  assert.match(g, /action "set"/);
});

test('the wording of the grant, the off texts and the cap are exactly the plan\'s words', () => {
  // with the change off, or the person's Never: carry on without research, say so, and (change off) name the switch once in words
  // the agent can pass on, without asking for it every time
  assert.equal(research.OWN_WORK_OFF, 'Research for an agent\'s own work is not switched on here: carry on without it and say so in your report. If the missing research matters, mention once that the owner can switch on "Agents may start a quick research run for their own work" on the Changes page.');
  assert.equal(research.RESEARCH_OFF, 'Deep research is switched off for the person you work for (they chose Never): do the work without it and say so in your report.');
  const entry = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'templates', 'behaviour-changes.json'), 'utf8')).changes.find((c) => c.id === 'research-own-work');
  assert.ok(research.OWN_WORK_OFF.includes(`"${entry.title.split(',')[0]}`), 'the off text names the entry the owner sees on the Changes page');
  assert.equal(research.AGENT_CAP_REACHED, CAP_TEXT);
  assert.ok(!/words more in agents/.test(entry.costs), 'the guidance is sent whether the entry is on or off: the costs do not name it');
  assert.equal(research.OWN_WORK_NEEDS_REASON, 'Give a one-sentence reason: why your work needs this research.');
  assert.match(research.autoQuickText('agent'), GRANT);
});


// ══ review round 1 ══
const realAskUser = () => require(path.join(ISO.inst, 'lib', 'sdk-chat.js')).__askUser.runAskUser;
const writableRes = () => ({ on() {}, write() { return true; }, writableEnded: false });

// S1: only the wait's own timer counts as "nobody answered"
test('S1: a typed answer NO_ANSWER is a typed answer: no quick run, the "no answer came" text, nothing counted', async () => {
  const L = load({ askAnswer: 'NO_ANSWER' });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.equal(out, 'No answer came. Answer normally, and offer a deep research run in one line at the end.');
  assert.match(await startQ(L), /^Ask first/);
  assert.equal(L.started.length, 0);
  assert.equal(L.ctx.capsToday().today.install, 0);
});

test('S1: a real short timeout through the REAL runAskUser starts the quick run; a stopped turn and typed text do not', async () => {
  const ask = realAskUser();
  const L = load({ settings: { researchOfferWaitSeconds: 1 }, realAsk: (agent, res, card, opts) => ask(agent, writableRes(), card, opts) });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.match(out, /^No answer came within 1 second, so a quick run started \(id dr-00000001\)\./);
  assert.equal(L.started.length, 1, 'the hub started it itself');
  assert.equal(L.started[0].startedBy, 'no-answer');
  // the real function: onTimeout runs for the timer only
  let n = 0;
  const q = { question: 'Q?', options: ['A'] };
  assert.equal(await ask('sam-agent', writableRes(), q, { timeoutMs: 5, onTimeout: () => { n += 1; } }), 'NO_ANSWER');
  assert.equal(n, 1, 'the timer');
  const ac = new AbortController();
  const p = ask('sam-agent', writableRes(), q, { timeoutMs: 60000, signal: ac.signal, onTimeout: () => { n += 1; } });
  ac.abort();
  assert.equal(await p, 'NO_ANSWER');
  assert.equal(n, 1, 'a stopped turn is not a timeout');
});

// S2: check, count and start in one synchronous step
test('S2: install cap 1, two agents start together while the model lookup is slow: one run starts and the count is 1', async () => {
  let later = 0;
  const L = load({ settings: { researchAgentCaps: { perAgent: 5, install: 1 } }, modelFn: async () => { await tick(); later += 1; return 'claude-sdk/claude-test-big'; } });
  for (const ag of ['sam-agent', 'ann-agent']) { L.hubTurn(ag); assert.match(await L.call(ag, { action: 'offer', question: 'Q ' + ag, for: 'own_work', reason: 'r' }), GRANT); }
  const outs = await Promise.all(['sam-agent', 'ann-agent'].map((ag) => L.call(ag, { action: 'start', question: 'Q ' + ag, sub_questions: SUBS })));
  assert.ok(later >= 2, 'the model lookups really were awaited');
  assert.equal(L.started.length, 1);
  assert.equal(outs.filter((o) => o === CAP_TEXT).length, 1);
  assert.equal(L.ctx.capsToday().today.install, 1);
});

test('S2: a count that cannot be recorded refuses the start (plain text, nothing started); a start that fails gives the count back', async () => {
  const COUNT_TEXT = 'Could not record today\'s count of research started by agents, so this run was not started; go on without it and say so in your report.';
  const B = load({ runnerExtra: { countAgentStart: () => { throw new Error('disk full'); } } });
  B.hubTurn('sam-agent'); await ownWork(B);
  assert.equal(await startQ(B), COUNT_TEXT);
  assert.equal(B.started.length, 0);
  const undone = [];
  const F = load({ startOk: false, runnerExtra: { uncountAgentStart: (g, d) => { undone.push([g, d]); return F.store.uncountAgentStart(g, d); } } });
  F.hubTurn('sam-agent'); await ownWork(F);
  assert.equal(await startQ(F), 'engine said no');
  assert.deepEqual(undone, [['sam-agent', '2026-11-25']]);
  assert.equal(F.ctx.capsToday().today.install, 0);
});

test('S2: uncountAgentStart takes back that day\'s counts and never goes below 0', () => {
  const s = research.createRunStore({ file: path.join(tmpDir(), 'r.json'), now: () => new Date(2026, 10, 25, 12).getTime() });
  s.countAgentStart('a'); s.countAgentStart('b');
  s.uncountAgentStart('a', '2026-11-25');
  assert.deepEqual(s.agentStartsToday(), { date: '2026-11-25', install: 1, agents: { b: 1 } });
  s.uncountAgentStart('a', '2026-11-25'); s.uncountAgentStart('b', '2026-11-25'); s.uncountAgentStart('b', '2026-11-25');
  assert.deepEqual(s.agentStartsToday(), { date: '2026-11-25', install: 0, agents: {} });
});

// S3: an unreadable runs file is not an empty count
test('S3: a malformed runs file: counting and reading the count throw, an auto start is refused, save keeps the earlier count', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'r.json');
  const now = () => new Date(2026, 10, 25, 12).getTime();
  const s = research.createRunStore({ file, now });
  assert.deepEqual(s.load(), [], 'a missing file is empty');
  assert.equal(s.agentStartsToday().install, 0);
  s.countAgentStart('a'); s.countAgentStart('a');
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => s.countAgentStart('a'));
  assert.throws(() => s.agentStartsToday());
  assert.throws(() => s.uncountAgentStart('a', '2026-11-25'));
  s.save([{ id: 'dr-1', agent: 'a', subQuestions: ['x', 'y'] }]);   // the next save after the failed read
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).agentStarts, { '2026-11-25': { install: 2, agents: { a: 2 } } }, 'the earlier count is kept, not reset');
  assert.equal(s.agentStartsToday().install, 2);
  // an unreadable path that is not "missing" is no empty file either
  const d2 = path.join(tmpDir(), 'dir.json'); fs.mkdirSync(d2);
  assert.throws(() => research.createRunStore({ file: d2, now }).agentStartsToday());
  // the handler: an agent's start is refused and nothing starts
  const L = load();
  L.hubTurn('sam-agent'); await ownWork(L);
  fs.writeFileSync(L.file, '[1,2');
  assert.match(await startQ(L), /^Could not record today's count of research started by agents/);
  assert.equal(L.started.length, 0);
  L.hubTurn('sam-agent');
  assert.match(await ownWork(L), /^Could not record today's count/, 'and no grant is given');
});

// R2 (review round 2): a file already damaged at start-up never resets the day's count
const COUNT_FAILED_RE = /^Could not record today's count of research started by agents/;
const copiesOf = (file) => fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(path.basename(file) + '.unreadable-')).sort();
const COPY_RE = /^r\.json\.unreadable-\d{8}-\d{6}-[0-9a-f]{4}$/;

test('R2: a runs file damaged at start-up: a uniquely named copy holds the damaged text, the new file is valid, today\'s count is unknown (refused) and tomorrow counts again', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'r.json');
  let clock = new Date(2026, 10, 25, 12).getTime();
  fs.writeFileSync(file, '{ "runs": [ damaged');
  const s = research.createRunStore({ file, now: () => clock });
  assert.deepEqual(s.load(), [], 'the damaged file loads as no runs');
  s.save([{ id: 'dr-1', agent: 'a', subQuestions: ['x', 'y'] }]);
  const copies = copiesOf(file);
  assert.equal(copies.length, 1);
  assert.match(copies[0], COPY_RE);
  assert.equal(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), '{ "runs": [ damaged', 'the damaged file is kept as it was');
  assert.equal(fs.existsSync(`${file}.unreadable`), false, 'the old fixed name is not used');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.agentStarts, { '2026-11-25': { install: 0, agents: {}, unknown: true } });
  assert.equal(saved.runs.length, 1);
  assert.throws(() => s.agentStartsToday(), /today's count was lost/);
  assert.throws(() => s.countAgentStart('a'), /today's count was lost/);
  s.uncountAgentStart('a', '2026-11-25');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).agentStarts['2026-11-25'].unknown, true, 'uncount leaves it unknown');
  s.save([]);   // later saves keep it unknown and make no second copy
  assert.equal(copiesOf(file).length, 1);
  assert.throws(() => s.agentStartsToday());
  // the next day is a fresh entry
  clock += 24 * 3600 * 1000;
  assert.deepEqual(s.agentStartsToday(), { date: '2026-11-26', install: 0, agents: {} });
  assert.equal(s.countAgentStart('a').install, 1);
  // the handler: an agent-started run is refused with the count text, a person's run still starts
  // (the hub starts with the file already damaged: a store that has never read a good count)
  let fresh = null;
  const L = load({ runnerExtra: { agentStartsToday: () => (fresh || L.store).agentStartsToday(), countAgentStart: (g) => (fresh || L.store).countAgentStart(g), uncountAgentStart: (g, d) => (fresh || L.store).uncountAgentStart(g, d) } });
  L.hubTurn('sam-agent'); await ownWork(L);
  fs.writeFileSync(L.file, '{ damaged');
  fresh = research.createRunStore({ file: L.file, now: () => new Date(2026, 10, 25, 12).getTime() });
  fresh.save([]);   // the first save after the damage: today becomes unknown
  assert.match(await startQ(L), COUNT_FAILED_RE);
  assert.equal(L.started.length, 0);
  L.turn('sam-agent');
  L.prefs.setChoice('u_sam', 'always');
  assert.match(await startQ(L), /^Started/, 'a person\'s own run still works');
});

test('R2: two incidents make two copies; a copy that cannot be made leaves the damaged file as it is and save throws', () => {
  const now = () => new Date(2026, 10, 25, 12).getTime();
  const dir = tmpDir();
  const file = path.join(dir, 'r.json');
  fs.writeFileSync(file, 'first damage');
  research.createRunStore({ file, now }).save([]);
  fs.writeFileSync(file, 'second damage');
  research.createRunStore({ file, now }).save([]);   // a fresh process, damaged again (same second)
  const copies = copiesOf(file);
  assert.equal(copies.length, 2, 'never overwritten, never merged');
  assert.deepEqual(copies.map((c) => fs.readFileSync(path.join(dir, c), 'utf8')).sort(), ['first damage', 'second damage']);
  // the copy cannot be made: the directory is read-only (or the copy is injected to fail)
  const d2 = tmpDir();
  const f2 = path.join(d2, 'r.json');
  fs.writeFileSync(f2, 'damaged and kept');
  const s2 = research.createRunStore({ file: f2, now });
  const real = fs.copyFileSync;
  fs.copyFileSync = () => { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; };
  try { assert.throws(() => s2.save([{ id: 'dr-1', agent: 'a', subQuestions: ['x', 'y'] }]), /EACCES/); } finally { fs.copyFileSync = real; }
  assert.equal(fs.readFileSync(f2, 'utf8'), 'damaged and kept', 'nothing written over it');
  assert.deepEqual(fs.readdirSync(d2), ['r.json']);
  // a later save, with copying working again, goes through
  s2.save([]);
  assert.equal(copiesOf(f2).length, 1);
});

// R1 (review round 2): a run belongs to the agent that started it, not to whoever has its name now
test('R1: a replaced agent (the stamp for the name changed): stop answers 404 and the run keeps running; isCurrentAgent says no', async () => {
  let stamp = 'stamp-1';
  const { runner, wakes } = makeRunner({ stampOf: () => stamp });
  const r = startAuto(runner);
  await tick();
  assert.equal(runner.isCurrentAgent(r.id), true);
  assert.equal(runner.isCurrentAgent(runner.get(r.id)), true);
  assert.equal(runner.isCurrentAgent('dr-ffffffff'), false);
  stamp = 'stamp-2';
  assert.equal(runner.isCurrentAgent(r.id), false);
  assert.equal(runner.isCurrentAgent(runner.get(r.id)), false);
  const out = runner.stop(r.id, { by: 'u_new' });
  assert.deepEqual(out, { ok: false, status: 404, error: 'No such research run.' });
  assert.equal(runner.get(r.id).state, 'running');
  assert.equal(runner.get(r.id).stoppedBy, undefined);
  await tick();
  assert.equal(wakes.length, 0, 'the new agent is not told');
});

test('R1: the handler side: status lists nothing, researchRunAgent is null, no progress event is published, for a run of a replaced agent', async () => {
  let stamp = 'stamp-1';
  const { runner } = makeRunner({ stampOf: () => stamp });
  const r = startAuto(runner, { question: 'A private question?' });
  await tick();
  const L = load();
  const published = [];
  L.ctx.hubEvents = { events: { publish: (t, p) => published.push({ t, p }) } };
  L.ctx.setRunner(runner);
  assert.equal(L.ctx.statusFor('sam-agent').length, 1, 'the same agent sees its run');
  assert.equal(L.ctx.runAgent(r.id), 'sam-agent');
  L.ctx.onProgress(runner.get(r.id));
  assert.equal(published.length, 1);
  stamp = 'stamp-2';
  assert.deepEqual(JSON.parse(JSON.stringify(L.ctx.statusFor('sam-agent'))), []);
  assert.equal(L.ctx.runAgent(r.id), null);
  L.ctx.onProgress(runner.get(r.id));
  assert.equal(published.length, 1, 'nothing published for it');
  const st = L.ctx.stopRun(r.id, 'u_new');
  assert.equal(st.ok, false);
  assert.equal(st.status, 404);
  assert.equal(runner.get(r.id).state, 'running');
});

// R3 (review round 2): nothing stale starts a paid run after the model lookup
const CHANGED_TEXT = 'The turn or its research choice changed while this run was being set up, so no run was started.';

test('R3a: the turn\'s signal aborts while the model lookup is slow: no run, nothing counted', async () => {
  const M = load();
  M.hubTurn('sam-agent');
  assert.match(await ownWork(M), GRANT);
  // the lookup for the start waits on a gate
  let open; const gate2 = new Promise((res) => { open = res; });
  M.ctx.getAgentModel = async () => { await gate2; return 'claude-sdk/claude-test-big'; };
  const ac = new AbortController();
  const p = M.ctx.run('sam-agent', { on() {}, writableEnded: false }, { action: 'start', question: 'Which judge is best?', sub_questions: SUBS }, { signal: ac.signal });
  await tick(); ac.abort(); open();
  assert.equal(await p, CHANGED_TEXT);
  assert.equal(M.started.length, 0);
  assert.equal(M.ctx.capsToday().today.install, 0, 'nothing counted');
});

test('R3b: a newer offer supersedes the approval during the lookup: no run, and the newer approval is not cleared', async () => {
  const L = load();
  const tr = L.hubTurn('sam-agent');
  await ownWork(L);
  assert.ok(tr.researchApproved);
  let open; const gate = new Promise((res) => { open = res; });
  L.ctx.getAgentModel = async () => { await gate; return 'claude-sdk/claude-test-big'; };
  const p = startQ(L);
  await tick();
  L.ctx.getAgentModel = async () => 'claude-sdk/claude-test-big';
  assert.match(await ownWork(L, { question: 'A newer question?' }), GRANT);   // supersedes: new approval, new generation
  const newer = tr.researchApproved;
  assert.equal(newer.question, 'A newer question?');
  open();
  assert.equal(await p, CHANGED_TEXT);
  assert.equal(L.started.length, 0);
  assert.equal(L.ctx.capsToday().today.install, 0);
  assert.equal(tr.researchApproved, newer, 'the newer approval stands');
});

test('R3c: the person\'s choice changes from always to ask during the lookup: no run', async () => {
  const L = load();
  L.prefs.setChoice('u_owner', 'always');
  L.hubTurn('sam-agent');
  let open; const gate = new Promise((res) => { open = res; });
  L.ctx.getAgentModel = async () => { await gate; return 'claude-sdk/claude-test-big'; };
  const p = startQ(L);
  await tick();
  L.prefs.setChoice('u_owner', 'ask');
  open();
  assert.equal(await p, CHANGED_TEXT);
  assert.equal(L.started.length, 0);
  // and with the choice kept, the same start goes through
  const K = load();
  K.prefs.setChoice('u_owner', 'always');
  K.hubTurn('sam-agent');
  assert.match(await startQ(K), /^Started/);
});

// S4: Always yes in a turn the person did not type
test('S4: Always (thorough) in a scheduled turn starts a thorough run, uncounted, startedBy always, with the notice and push', async () => {
  const L = load();
  L.prefs.setChoice('u_owner', 'always'); L.prefs.setAlwaysLevel('u_owner', 'thorough');
  L.hubTurn('sam-agent');
  assert.match(await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' }), /thorough deep research run/);
  assert.match(await startQ(L, { level: 'thorough' }), /^Started/);
  assert.equal(L.started[0].level, 'thorough');
  assert.equal(L.started[0].startedBy, 'always');
  assert.deepEqual(JSON.parse(JSON.stringify(L.ctx.capsToday().today)), { install: 0, agents: {} }, 'not counted');
  assert.equal(L.pushes.length, 1);
  assert.equal(L.pushes[0].p.title, 'Sam-agent started thorough research because you chose Always yes');
  // quick Always: the same, and without an offer first
  const Q = load();
  Q.prefs.setChoice('u_owner', 'always');
  Q.hubTurn('sam-agent');
  assert.match(await startQ(Q), /^Started/);
  assert.equal(Q.started[0].startedBy, 'always');
  assert.equal(Q.pushes.length, 1);
  // in a turn the person typed it stays the person's own run
  const T = load();
  T.prefs.setChoice('u_sam', 'always');
  T.turn('sam-agent');
  assert.match(await startQ(T), /^Started/);
  assert.equal(T.started[0].startedBy, 'person');
  assert.equal(T.pushes.length, 0);
});

test('S4: a run started under Always can be stopped (state stopped, the agent told) and made thorough while quick', async () => {
  const { runner, wakes } = makeRunner();
  const r = startAuto(runner, { startedBy: 'always', reason: '' });
  assert.equal(r.ok, true);
  await tick();
  assert.equal(runner.get(r.id).startedBy, 'always');
  const st = runner.stop(r.id, { by: 'u_owner' });
  assert.equal(st.ok, true);
  assert.equal(runner.get(r.id).state, 'stopped');
  await until(() => wakes.length >= 1);
  assert.match(wakes[0].message, /^\[Deep research stopped\]/);
  const M = makeRunner();
  const q = startAuto(M.runner, { startedBy: 'always', reason: '' });
  await tick();
  const up = M.runner.upgrade(q.id);
  assert.equal(up.ok, true, 'an Always quick run can be made thorough');
  assert.equal(M.runner.get(up.newId).level, 'thorough');
});

test('S4: "ask" in a scheduled turn still follows the own work path (quick, counted, startedBy agent)', async () => {
  const L = load();
  L.prefs.setChoice('u_owner', 'ask');
  L.hubTurn('sam-agent');
  assert.match(await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' }), GRANT);
  assert.match(await startQ(L), /^Started/);
  assert.equal(L.started[0].startedBy, 'agent');
  assert.equal(L.started[0].level, 'quick');
  assert.equal(L.ctx.capsToday().today.install, 1);
});

// S5: upgrade only for the agent the run was for
test('S5: upgrade is refused (409) when the agent was replaced; nothing changes', async () => {
  let stamp = 'stamp-1';
  const { runner, wakes } = makeRunner({ stampOf: () => stamp });
  const r = startAuto(runner);
  await tick();
  stamp = 'stamp-2';   // the agent was deleted and a new one took the name
  const up = runner.upgrade(r.id);
  assert.equal(up.ok, false);
  assert.equal(up.status, 409);
  assert.equal(up.error, 'The agent this run was for is no longer here, so it can\'t be made thorough.');
  assert.equal(runner.get(r.id).state, 'running');
  assert.equal(runner.list().length, 1, 'no thorough run was started');
  await tick();
  assert.equal(wakes.length, 0);
});

// S6: routes
test('S6: stop and upgrade need a signed-in person: a service call is refused with 403, and the by is the person\'s id', async () => {
  const svc = routeHarness({ user: null, hubService: true });
  for (const p of ['/api/research/stop', '/api/research/upgrade']) {
    const o = await svc(p, 'POST', { id: 'dr-aaaaaaaa' });
    assert.equal(o.out.code, 403);
    assert.deepEqual(JSON.parse(JSON.stringify(o.out.obj)), { error: 'Sign in first.' });
    assert.equal(o.calls.length, 0);
  }
  const nobody = await routeHarness({ user: null })('/api/research/stop', 'POST', { id: 'dr-aaaaaaaa' });
  assert.equal(nobody.out.code, 403);
});

test('S6: the caps route says so when the count cannot be read (no zeros)', async () => {
  const a = SERVER.indexOf("if (pathname === '/api/research/caps' && req.method === 'GET') {");
  const b = SERVER.indexOf('// ── Session/History Routes');
  let out = null;
  const sdk = { researchCapsToday: () => { throw new Error('unreadable'); }, researchAgentCaps: () => ({ perAgent: 2, install: 7 }) };
  const ctx = vm.createContext({ pathname: '/api/research/caps', req: { method: 'GET' }, res: {}, jsonResponse: (r, c, o) => { out = { c, o }; }, require: () => sdk });
  vm.runInContext('(() => {' + SERVER.slice(a, b) + '})()', ctx);
  assert.equal(out.c, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(out.o)), { caps: { perAgent: 2, install: 7 }, today: null, error: 'Could not read today\'s count.' });
  // and the real function throws on a malformed file instead of returning zeros
  const L = load();
  L.hubTurn('sam-agent'); await ownWork(L); await startQ(L);
  fs.writeFileSync(L.file, 'garbage');
  assert.throws(() => L.ctx.capsToday());
});

// S7: wait 0 while the switch is off
test('S7: wait 0 with the switch off shows no card and returns the new text; with the switch on it still starts a quick run at once', async () => {
  assert.equal(research.WAIT_ZERO_OFF, 'The question card is set not to wait here (0 seconds), and research started without a yes is not switched on, so nobody was asked: answer normally, and end with a one-line offer of deep research.');
  const O = load({ ons: ['deep-research'], settings: { researchOfferWaitSeconds: 0 } });
  O.turn('sam-agent');
  assert.equal(await O.call('sam-agent', { action: 'offer', question: 'Q?' }), research.WAIT_ZERO_OFF);
  assert.equal(O.asked.length, 0);
  assert.match(await startQ(O, { question: 'Q?' }), /^Ask first/);
  const N = load({ settings: { researchOfferWaitSeconds: 0 } });
  N.turn('sam-agent');
  assert.match(await N.call('sam-agent', { action: 'offer', question: 'Q?' }), /^Research questions start at the quick level without asking here/);
  assert.equal(N.started.length, 1, 'the hub started it itself');
  assert.equal(N.started[0].startedBy, 'no-answer');
  // with the switch off and a real wait, a timeout still gets the old text
  const W = load({ ons: ['deep-research'], askAnswer: 'TIMEOUT', settings: { researchOfferWaitSeconds: 45 } });
  W.turn('sam-agent');
  assert.equal(await W.call('sam-agent', { action: 'offer', question: 'Q?' }), 'No answer came. Answer normally, and offer a deep research run in one line at the end.');
});

// S9: stopped runs and upgradable
test('S9: a stopped run is sent once with state stopped and active false; upgradable follows the interface (always included)', async () => {
  const published = [];
  const L = load();
  L.ctx.hubEvents = { events: { publish: (t, p) => published.push({ t, p: JSON.parse(JSON.stringify(p)) }) } };
  const { runner } = makeRunner({ onProgress: (run) => L.ctx.onProgress(run) });
  L.ctx.setRunner(runner);
  const r = startAuto(runner, { startedBy: 'always', reason: '' });
  await tick();
  assert.equal(published.find((e) => e.p.id === r.id).p.upgradable, true, 'a quick Always run is upgradable');
  assert.equal(published.find((e) => e.p.id === r.id).p.startedBy, 'always');
  assert.equal(runner.stop(r.id).ok, true);
  const stopped = published.filter((e) => e.p.id === r.id && e.p.state === 'stopped');
  assert.equal(stopped.length, 1, 'sent once');
  assert.equal(stopped[0].p.active, false);
  assert.equal(stopped[0].p.upgradable, false);
  assert.deepEqual(L.ctx.statusFor('sam-agent').map((x) => x.id), [], 'a stopped run is not in the status list');
  const T = makeRunner({ onProgress: (run) => L.ctx.onProgress(run) });
  L.ctx.setRunner(T.runner);
  const th = startAuto(T.runner, { level: 'thorough', startedBy: 'always', reason: '' });
  await tick();
  assert.equal(published.filter((e) => e.p.id === th.id)[0].p.upgradable, false, 'a thorough run is not');
});

// ── review round 3 ──
// T1: a research_progress event reaches a person only while the run is current for the agent in the event and they may see that agent now
test('T1: researchEventVisible drops an event of a replaced agent\'s run and keeps one of a current run; a member needs access now; other types pass', async () => {
  let stamp = 'stamp-1';
  const { runner } = makeRunner({ stampOf: () => stamp });
  const r = startAuto(runner, { question: 'A private question?' });
  await tick();
  const agents = [{ name: 'sam-agent', owner: 'u_sam' }];
  const L = load({ agents });
  L.ctx.setRunner(runner);
  const ev = { type: 'research_progress', agent: 'sam-agent', id: r.id, state: 'running' };
  const sam = { id: 'u_sam', role: 'member' };
  const other = { id: 'u_other', role: 'member' };
  assert.equal(L.ctx.eventVisible(ev, sam, false), true, 'the owner of a current run');
  assert.equal(L.ctx.eventVisible(ev, other, false), false, 'a member with no access to the agent');
  assert.equal(L.ctx.eventVisible(ev, other, true), true, 'an admin');
  assert.equal(L.ctx.eventVisible({ ...ev, agent: 'someone-else' }, sam, true), false, 'the run belongs to another agent name');
  assert.equal(L.ctx.eventVisible({ ...ev, id: 'dr-ffffffff' }, sam, true), false, 'no such run any more');
  assert.equal(L.ctx.eventVisible({ type: 'agent_updated', agent: 'sam-agent' }, other, false), true, 'other types are not this filter\'s');
  stamp = 'stamp-2';   // the name now belongs to a new agent
  assert.equal(L.ctx.eventVisible(ev, sam, false), false, 'a replaced agent: the old run\'s event is dropped');
  assert.equal(L.ctx.eventVisible(ev, sam, true), false, 'also for an admin');
  // review r9: a research report turn's turn_start / turn_end (the question in origin.label) need access NOW, not only at connection
  const end = { type: 'turn_end', agent: 'sam-agent', origin: { kind: 'research_report', from: 'hub', label: 'A private question?' }, ok: true, reply: '' };
  assert.equal(L.ctx.eventVisible(end, sam, false), true, 'the agent\'s member, still allowed');
  assert.equal(L.ctx.eventVisible(end, other, false), false, 'a member who may not see the agent (now) gets no report turn event');
  assert.equal(L.ctx.eventVisible({ ...end, type: 'turn_start' }, other, false), false, 'nor its start');
  assert.equal(L.ctx.eventVisible(end, other, true), true, 'an admin');
  assert.equal(L.ctx.eventVisible({ ...end, agent: undefined }, sam, false), false, 'a report turn event without an agent is dropped');
  assert.equal(L.ctx.eventVisible({ type: 'turn_end', agent: 'sam-agent', origin: { kind: 'job_notice' } }, other, false), true, 'other turns are not this filter\'s');
});

test('T1: server.js passes researchEventVisible as the /api/events eventFilter for people only', () => {
  const m = SERVER.match(/events\.subscribe\(req, res, \{[^\n]*\}\);/);
  assert.ok(m, 'the people subscribe call');
  // changed (review r9): every event goes through it, so research report turns are checked too; it passes other events at once
  assert.match(m[0], /eventFilter: \(ev\) => require\('\.\/lib\/sdk-chat'\)\.researchEventVisible\(ev, req\.hubUser, isAdmin\)/);
  // the hub service keeps its own stream with no filter (review r2 of local_model: but no event made for one person)
  assert.match(SERVER, /if \(req\.hubService\) return require\('\.\/lib\/hub-events'\)\.events\.subscribe\(req, res, null, \{ personEvents: false \}\);/);
});

// T2: a run is saved before anything happens
const FULL_DISK = 'Could not save the research run, so it was not started; try again in a few minutes.';
function failingStore(state) {
  const saved = [];
  return { saved, load: () => [], save: (runs) => { if (state.fail) throw new Error('ENOSPC'); saved.push(runs.map((r) => ({ id: r.id, state: r.state }))); } };
}

test('T2: a store whose save throws: start answers ok false, nothing is added or emitted, nothing executes', async () => {
  const state = { fail: true };
  const store = failingStore(state);
  const emitted = [];
  const logs = [];
  const { runner, spawns } = makeRunner({ store, onProgress: (r) => emitted.push(r.id), log: (l) => logs.push(l) });
  const r = startAuto(runner);
  assert.deepEqual(r, { ok: false, error: FULL_DISK });
  await tick(); await tick();
  assert.deepEqual(runner.list(), []);
  assert.equal(emitted.length, 0);
  assert.equal(spawns.length, 0);
  assert.ok(logs.some((l) => /could not save a new run: ENOSPC/.test(l)));
  state.fail = false;
  assert.equal(startAuto(runner).ok, true, 'once the disk has room, the same start works');
  await tick();
  assert.equal(runner.list().length, 1);
});

test('T2: upgrade with a store that cannot save: the quick run keeps running (not aborted), no thorough run exists, 409 with the reason', async () => {
  const state = { fail: false };
  const store = failingStore(state);
  const emitted = [];
  const { runner, spawns } = makeRunner({ store, onProgress: (r) => emitted.push(`${r.id}:${r.state}`) });
  const q = startAuto(runner);
  assert.equal(q.ok, true);
  await tick();
  const before = emitted.length;
  const spawnsBefore = spawns.length;
  state.fail = true;
  const out = runner.upgrade(q.id, { by: 'u_sam' });
  assert.equal(out.ok, false);
  assert.equal(out.status, 409);
  assert.equal(out.error, `A thorough run could not start: ${FULL_DISK}`);
  await tick(); await tick();
  assert.equal(runner.get(q.id).state, 'running');
  assert.equal(runner.get(q.id).upgradedTo, undefined);
  assert.equal(runner.list().length, 1, 'no thorough run');
  assert.equal(emitted.length, before, 'nothing emitted');
  assert.equal(spawns.length, spawnsBefore, 'nothing dispatched, the quick run was not aborted');
  // with room again the upgrade saves the retirement and the new run in one write
  state.fail = false;
  const ok = runner.upgrade(q.id, { by: 'u_sam' });
  assert.equal(ok.ok, true);
  const last = store.saved[store.saved.length - 1];
  assert.deepEqual(last.map((x) => x.state).sort(), ['running', 'stopped']);
  assert.equal(last.find((x) => x.id === q.id).state, 'stopped');
});

test('T2: a snapshot whose save failed is never written later by a count', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'research-runs.json');
  const store = research.createRunStore({ file });
  const run = (id) => ({ id, agent: 'sam-agent', subQuestions: ['a', 'b'], state: 'running' });
  store.save([run('dr-good0001')]);
  // a directory where the temporary file goes makes the write fail
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(tmp);
  assert.throws(() => store.save([run('dr-good0001'), run('dr-lost0002')]));
  fs.rmdirSync(tmp);
  store.countAgentStart('sam-agent');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(d.runs.map((r) => r.id), ['dr-good0001'], 'the failed snapshot is not in the file');
  assert.equal(Object.values(d.agentStarts)[0].install, 1);
});

// T3: a start that relies on the stored Always re-checks it, also when it came from an Always offer
test('T3: an Always offer approves, then the choice becomes never or ask before the start: no run, the changed text', async () => {
  for (const later of ['never', 'ask']) {
    const L = load();
    L.prefs.setChoice('u_owner', 'always');
    L.hubTurn('sam-agent');
    await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
    L.prefs.setChoice('u_owner', later);
    assert.equal(await startQ(L), CHANGED_TEXT, later);
    assert.equal(L.started.length, 0, later);
  }
});

test('T3: an Always offer, the choice and level unchanged: the run starts; a thorough Always offer whose level changed does not', async () => {
  const L = load();
  L.prefs.setChoice('u_owner', 'always');
  L.hubTurn('sam-agent');
  await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.match(await startQ(L), /^Started/);
  assert.equal(L.started.length, 1);
  const T = load();
  T.prefs.setChoice('u_owner', 'always'); T.prefs.setAlwaysLevel('u_owner', 'thorough');
  T.hubTurn('sam-agent');
  await T.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  T.prefs.setAlwaysLevel('u_owner', 'quick');
  assert.equal(await startQ(T, { level: 'thorough' }), CHANGED_TEXT);
  assert.equal(T.started.length, 0);
});

// ── E (design fixes): the card says what happens if nobody answers; the push title; the done event carries the wait ──
// changed on purpose (review r1): the hub starts the run itself and checks the limit again then, so the card names that one way a start can still be refused
// Easel 2026-11-29: said once, in the waiting line
test('E7: the question has no "No answer in" sentence, whatever the wait; onNoAnswer still says quick-research', async () => {
  for (const secs of [undefined, 30, 60, 600]) {
    const L = load({ askAnswer: 'No', settings: secs === undefined ? {} : { researchOfferWaitSeconds: secs } });
    L.turn('sam-agent');
    await L.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
    assert.doesNotMatch(L.asked[0].card.question, /No answer in/);
    assert.doesNotMatch(L.asked[0].card.question, /quick run starts/);
    assert.equal(L.asked[0].card.onNoAnswer, 'quick-research');
  }
});
// Easel 2026-11-29: said once, in the waiting line
test('E7: no sentence with the change off either; no card at all when the wait is 0', async () => {
  const off = load({ ons: ['deep-research'], askAnswer: 'No' });
  off.turn('sam-agent');
  await off.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.equal(off.asked.length, 1);
  assert.doesNotMatch(off.asked[0].card.question, /No answer in/);
  assert.equal(off.asked[0].card.onNoAnswer, 'carry-on');
  const zero = load({ askAnswer: 'No', settings: { researchOfferWaitSeconds: 0 } });
  zero.turn('sam-agent');
  await zero.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  assert.equal(zero.asked.length, 0);
  // cardFor itself: never a tail, whatever the wait (the wait line says it)
  for (const o of [{ noAnswerWait: 90 }, {}, { noAnswerWait: 0 }, { noAnswerWait: 90, limitUsed: true }]) {
    assert.equal(research.cardFor('claude-sdk/claude-test-big', { asker: 'Sam-agent', topic: 'Q?', ...o }).question, 'Research this in depth? “Q?”');
  }
});
test('E4: the ask_user_done event carries waitedSeconds only when the wait\'s own timer ended the question', async () => {
  const ask = realAskUser();
  const bus = require(path.join(ISO.inst, 'lib', 'hub-events.js')).events;
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user_done') seen.push(ev.data || ev); });
  try {
    const q = { question: 'Q?', options: ['A'] };
    assert.equal(await ask('sam-agent', writableRes(), q, { timeoutMs: 1500 }), 'NO_ANSWER');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].result, 'no_answer');
    assert.equal(seen[0].waitedSeconds, 2, 'Math.round(1500 / 1000)');
    const ac = new AbortController();
    const p = ask('sam-agent', writableRes(), q, { timeoutMs: 60000, signal: ac.signal });
    ac.abort();
    await p;
    assert.equal(seen.length, 2);
    assert.equal(seen[1].result, 'no_answer');
    assert.equal('waitedSeconds' in seen[1], false, 'a stopped turn is not a wait that ran out');
    assert.equal(seen[1].stopped, true, 'the event says the stop ended it');
    assert.equal('stopped' in seen[0], false, 'the timer ending it is not a stop');
  } finally { off(); }
});
test('E8: the push title for Always yes reads "started {quick|thorough} research because you chose Always yes"', async () => {
  const Q = load();
  Q.prefs.setChoice('u_owner', 'always');
  Q.hubTurn('sam-agent');
  await Q.call('sam-agent', { action: 'offer', question: 'Which judge is best?' });
  await startQ(Q);
  assert.equal(Q.pushes[0].p.title, 'Sam-agent started quick research because you chose Always yes');
});

// ── the card does what it says when nobody answers: the hub starts the quick run itself ──
const Q = 'Which judge is best?';
const STARTED_2M = 'No answer came within 2 minutes, so a quick run started (id dr-00000001). Its report will come to this chat when it is done; do not start another run for this question. Tell the person in one line that a quick run started because nobody answered, then carry on.';
test('H1: silence with the limit left: the hub starts the quick run (startedBy no-answer, the offer\'s sub_questions, counted); the card promised it', async () => {
  const L = load({ askAnswer: 'TIMEOUT' });
  L.turn('sam-agent');
  assert.equal(await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: ['plan one', 'plan two', 'plan three'] }), STARTED_2M);
  // Easel 2026-11-29: said once, in the waiting line
  assert.doesNotMatch(L.asked[0].card.question, /No answer in/);
  assert.equal(L.asked[0].card.onNoAnswer, 'quick-research');
  assert.equal(L.started.length, 1);
  const s = L.started[0];
  assert.equal(s.startedBy, 'no-answer'); assert.equal(s.level, 'quick'); assert.equal(s.waitSeconds, 120);
  assert.equal(s.question, Q);
  assert.deepEqual(JSON.parse(JSON.stringify(s.subQuestions)), ['plan one', 'plan two', 'plan three']);
  assert.equal(L.ctx.capsToday().today.agents['sam-agent'], 1, 'counted like any start without a yes');
  assert.equal(L.pushes.length, 1, 'the owner is told');
  // the approval is spent: an agent's later start for the same question is refused
  assert.match(await startQ(L), /^Ask first/);
  assert.equal(L.started.length, 1);
});
test('H1: no sub_questions, or invalid ones: the hub\'s two (the question; "Recent findings, figures and sources on: <question>")', async () => {
  const FALLBACK = [Q, 'Recent findings, figures and sources on: ' + Q];
  for (const subs of [undefined, [], ['only one'], ['same', 'same'], 'junk', [1, 2], ['x'.repeat(501), 'ok'], ['1', '2', '3', '4', '5', '6', '7', '8', '9']]) {
    const L = load({ askAnswer: 'TIMEOUT' });
    L.turn('sam-agent');
    await L.call('sam-agent', { action: 'offer', question: Q, ...(subs === undefined ? {} : { sub_questions: subs }) });
    assert.equal(L.started.length, 1, JSON.stringify(subs));
    assert.deepEqual(JSON.parse(JSON.stringify(L.started[0].subQuestions)), FALLBACK, JSON.stringify(subs));
  }
  // a long question is cut to the runner's 500 characters in both
  const L = load({ askAnswer: 'TIMEOUT' });
  L.turn('sam-agent');
  await L.call('sam-agent', { action: 'offer', question: 'q'.repeat(900) });
  assert.ok(L.started[0].subQuestions.every((x) => x.length <= 500));
});
test('H1: the stored choice becomes Never while the card waits: on silence nothing starts, answered like a stored Never', async () => {
  let L;
  L = load({ askAnswer: () => { L.prefs.setChoice('u_sam', 'never'); return 'TIMEOUT'; } });
  assert.equal(L.prefs.choiceOf('u_sam'), 'ask', 'the stored choice starts as ask');
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  assert.equal(L.prefs.choiceOf('u_sam'), 'never', 'the switch happened while the card was open');
  assert.equal(L.started.length, 0, 'the run the card promised now does not start');
  assert.equal(out, 'The person chose never to be asked about deep research. Answer normally (what you know, plus a quick search if needed). Do not offer research.', 'the stored-Never answer, same as researchLib.offerText');
  assert.equal(L.ctx.capsToday().today.install, 0, 'nothing counted');
  assert.match(await startQ(L), /^Ask first/, 'no approval left behind');
});
test('H1: the stored choice still ask while the card waits: on silence the quick run starts as before', async () => {
  let L;
  L = load({ askAnswer: () => { assert.equal(L.prefs.choiceOf('u_sam'), 'ask'); return 'TIMEOUT'; } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  assert.equal(out, STARTED_2M, 'today\'s behaviour, unchanged');
  assert.equal(L.started.length, 1);
  assert.equal(L.started[0].startedBy, 'no-answer');
});
test('H1: the tool\'s description and the guidance tell the agent to pass sub_questions with the offer', () => {
  assert.match(research.TOOL.parameters.properties.sub_questions.description, /For offer: your plan of 2 to 8, used if a quick run starts because nobody answered/);
  const L = load();
  assert.match(L.ctx.guidance('sam-agent'), /When you offer, also pass sub_questions, your plan of 2 to 8/);
});
test('H2: limit used up when the card is built: the card says nothing starts, onNoAnswer research-limit; on silence nothing starts and the result says so', async () => {
  const L = load({ askAnswer: 'TIMEOUT', settings: { researchAgentCaps: { perAgent: 1, install: 10 } } });
  L.store.countAgentStart('sam-agent');
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  // Easel 2026-11-29: said once, in the waiting line
  assert.doesNotMatch(L.asked[0].card.question, /No answer in|nothing starts/);
  assert.doesNotMatch(L.asked[0].card.question, /quick run starts/);
  assert.equal(L.asked[0].card.onNoAnswer, 'research-limit');
  assert.equal(out, "Nobody answered within 2 minutes and today's limit for research started without a yes is used up, so no run was started: answer normally, and say in your reply that the research was not done.");
  assert.equal(L.started.length, 0);
  assert.equal(L.ctx.capsToday().today.install, 1, 'nothing more counted');
  assert.match(await startQ(L), /^Ask first/);
});
test('H2: the count unreadable when the card is built: "could not be read", onNoAnswer research-count, nothing starts', async () => {
  const L = load({ askAnswer: 'TIMEOUT', runnerExtra: { agentStartsToday: () => { throw new Error('damaged'); } } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  // Easel 2026-11-29: said once, in the waiting line
  assert.doesNotMatch(L.asked[0].card.question, /No answer in|nothing starts/);
  // changed on purpose (review r1): an unreadable count has its own no-answer word, so the waiting line does not say the limit is used up
  assert.equal(L.asked[0].card.onNoAnswer, 'research-count');
  assert.match(out, /^Nobody answered within 2 minutes and today's research count could not be read, so no run was started: answer normally/);
  assert.equal(L.started.length, 0);
});
test('H3: limit left at card time but used up at silence: no run, "No answer came ..., but no run was started: <the cap text>"', async () => {
  let L;
  L = load({ askAnswer: () => { L.store.countAgentStart('sam-agent'); return 'TIMEOUT'; }, settings: { researchAgentCaps: { perAgent: 1, install: 10 } } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  // Easel 2026-11-29: said once, in the waiting line
  assert.equal(L.asked[0].card.onNoAnswer, 'quick-research', 'the limit was left when the card was built');
  assert.doesNotMatch(L.asked[0].card.question, /No answer in/);
  assert.equal(out, 'No answer came within 2 minutes, but no run was started: ' + CAP_TEXT);
  assert.equal(L.started.length, 0);
  assert.equal(L.ctx.capsToday().today.install, 1, 'nothing counted by the hub');
  assert.match(await startQ(L), /^Ask first/, 'no approval left behind');
});
test('H3: the runner refusing the start: the count is given back, the text names the refusal', async () => {
  const L = load({ askAnswer: 'TIMEOUT', startOk: false });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  assert.equal(out, 'No answer came within 2 minutes, but no run was started: engine said no');
  assert.equal(L.ctx.capsToday().today.install, 0, 'uncounted');
  assert.equal(L.started.length, 0);
  assert.match(await startQ(L), /^Ask first/);
});
test('H3: the count becoming unreadable at silence: the COUNT_FAILED text after the prefix', async () => {
  let broken = false;
  const L = load({ askAnswer: () => { broken = true; return 'TIMEOUT'; }, runnerExtra: { agentStartsToday: () => { if (broken) throw new Error('damaged'); return { date: '2026-11-25', install: 0, agents: {} }; } } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  assert.equal(out, 'No answer came within 2 minutes, but no run was started: ' + research.COUNT_FAILED);
  assert.equal(L.started.length, 0);
});
test('H4: an explicit No, a Skip, a typed answer and Never start nothing; the auto behaviour off makes no promise and starts nothing; own_work is unchanged', async () => {
  for (const ans of ['No', 'SKIPPED', 'Never', 'Please look at last year only']) {
    const L = load({ askAnswer: ans });
    L.turn('sam-agent');
    await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
    assert.equal(L.started.length, 0, ans);
  }
  const off = load({ ons: ['deep-research'], askAnswer: 'TIMEOUT' });
  off.turn('sam-agent');
  assert.equal(await off.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS }), 'No answer came. Answer normally, and offer a deep research run in one line at the end.');
  assert.doesNotMatch(off.asked[0].card.question, /No answer in/);
  assert.equal(off.asked[0].card.onNoAnswer, 'carry-on');
  assert.equal(off.started.length, 0);
  const o = load();
  o.hubTurn('sam-agent');
  assert.match(await ownWork(o, { sub_questions: SUBS }), GRANT, 'own work still tells the agent to start');
  assert.equal(o.started.length, 0, 'and the agent starts it');
});
test('H5: wait 0 with the auto behaviour on: no card, the hub starts the quick run itself', async () => {
  const L = load({ settings: { researchOfferWaitSeconds: 0 } });
  L.turn('sam-agent');
  const out = await L.call('sam-agent', { action: 'offer', question: Q, sub_questions: SUBS });
  assert.equal(L.asked.length, 0);
  assert.equal(out, 'Research questions start at the quick level without asking here (the wait for an answer is set to 0), so a quick run started (id dr-00000001). Its report will come to this chat when it is done; do not start another run for this question. Tell the person in one line that a quick run started, then carry on.');
  assert.equal(L.started[0].startedBy, 'no-answer');
  assert.equal(L.started[0].waitSeconds, 0);
});
test('H6: the new texts and the card sentences from the plain functions', () => {
  // Easel 2026-11-29: said once, in the waiting line
  assert.doesNotMatch(research.cardFor('claude-sdk/claude-test-big', { asker: 'Sam', topic: 'Q?', noAnswerWait: 120, noAnswerState: 'limit' }).question, /No answer in|nothing starts/);
  assert.doesNotMatch(research.cardFor('claude-sdk/claude-test-big', { asker: 'Sam', topic: 'Q?', noAnswerWait: 120, noAnswerState: 'count' }).question, /No answer in|nothing starts/);
  assert.equal(research.cardFor('claude-sdk/claude-test-big', { asker: 'Sam', topic: 'Q?', noAnswerWait: 120, noAnswerState: 'limit' }).question, 'Research this in depth? “Q?”');
  assert.equal(research.noAnswerNotStartedText(0, 'why'), 'The wait for an answer is set to 0, but no run was started: why');
});
test('polish 2: the report of a run started because nobody answered says so in one line', () => {
  const m = research.reportMessage({ id: 'dr-1', question: 'Which judge is best?', report: 'The report.', level: 'quick', startedBy: 'no-answer', waitSeconds: 120 });
  assert.match(m, /Nobody answered the question about research within 2 minutes, so this was done as a quick run\./);
  assert.doesNotMatch(research.reportMessage({ id: 'dr-1', question: 'Q', report: 'The report.', level: 'quick', startedBy: 'person' }), /Nobody answered/);
});
test('polish 2: cardFor carries no promise about silence in the question (the wait line says it), the limit used up or not', () => {
  const q = (o) => research.cardFor('claude-sdk/claude-test-big', { asker: 'Sam-agent', topic: 'Q?', noAnswerWait: 120, ...o }).question;
  // changed on purpose (confirm-card polish 2)
  assert.equal(q({ limitUsed: true }), 'Research this in depth? “Q?”');
  assert.equal(q({}), 'Research this in depth? “Q?”');
  assert.equal(research.cardFor('claude-sdk/claude-test-big', {}).question, 'Research this in depth?', 'no topic: no quotes');
});
