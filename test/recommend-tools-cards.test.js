'use strict';
// The card each approval-card tool raises carries the agent's recommendation (design sections 1 and 4): recommend {choice, label, why} for
// 'yes' and for 'no', and null when the agent gave none (nothing is invented). behaviour_change falls back to the change's stored advice.
// Schemas are in recommend-tools.test.js. lib/ comes from a throwaway install (test/helpers/isolated-install.js); no model or network call.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('rec-cards-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json'] });
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel Bright', icon: '🦉', category: 'specialist', owner: admin.id },
]));
const sdk = L('sdk-chat');
const TP = sdk.__teamPlan;
const S = sdk.__settingsTool;
const { pendingQuestions } = sdk.__askUser;
after(() => { pendingQuestions.clear(); });

const WHY = 'It saves you a trip to the settings page.';
const REASON = 'You asked me to look after this.';
const rec = (choice, label, why = WHY) => ({ choice, label, why });
function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch { /* not json */ } } return out; } };
}
const questionsOf = (res) => res.events().map((e) => e.gateway).filter((g) => g && g.type === 'ask_user_question');
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; let v; while (!(v = fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return v; };
let tn = 0;
const turnOf = (over = {}) => ({ turnId: `rc-t${++tn}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over });
function startTurn(agent, over = {}) { const t = { ...turnOf(over), abortController: new AbortController() }; S.turnRegistry.set(agent, t); return t; }
// the three recommend inputs of a confirm card: yes, no, none
const GIVEN = [{ recommend: 'yes', recommend_why: WHY }, { recommend: 'no', recommend_why: WHY }, {}];


// ── tools that raise their card from their own library (a stand-in ask) ─────────────────────────────────────────────────────

test('change_setting: the card carries recommend for yes (Confirm shown as the card\'s own yes words), no (Cancel shown as its no words) and null', async () => {
  const settingsTool = L('settings-tool');
  const BOX = 'OPT-0053';
  const cards = [];
  for (const g of GIVEN) {
    const st = settingsTool.createSettingsTool({ folders: () => [], keptJobs: () => [], heldTasks: () => [], boxed: () => true });
    const ctx = { agentName: 'maestro', turn: turnOf(), stillOffered: () => true, emit: () => {}, onAgentChanged: null, ask: async (a) => { cards.push(a); return 'Cancel'; } };
    await st.run({ action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: REASON, ...g }, ctx);
  }
  assert.equal(cards.length, 3);
  const c = cards[0].change;
  assert.deepEqual(cards[0].recommend, rec('Confirm', c.yesLabel));
  assert.deepEqual(cards[1].recommend, rec('Cancel', c.noLabel));
  assert.equal(cards[2].recommend, null);
  assert.deepEqual(cards[0].options, ['Confirm', 'Cancel']);
});

test('change_setting: a recommend that is neither yes nor no gives no recommendation', async () => {
  const settingsTool = L('settings-tool');
  const cards = [];
  const st = settingsTool.createSettingsTool({ folders: () => [], keptJobs: () => [], heldTasks: () => [], boxed: () => true });
  const ctx = { agentName: 'maestro', turn: turnOf(), stillOffered: () => true, emit: () => {}, ask: async (a) => { cards.push(a); return 'Cancel'; } };
  await st.run({ action: 'set', setting: 'OPT-0053', agent: 'hazel', value: 'off', reason: REASON, recommend: 'Confirm', recommend_why: WHY }, ctx);
  assert.equal(cards[0].recommend, null);
});

test('local_model: the card carries recommend for yes, no and null', async () => {
  const lm = L('local-model-tool').createLocalModelTool({ rediscover: () => Promise.resolve() });
  const cards = [];
  for (const g of GIVEN) {
    await lm.run({ action: 'add', id: 'm1', model: { engine: 'command', cmd: `${process.execPath} --serve --port \${PORT}` }, reason: REASON, ...g }, { agentName: 'maestro', turn: turnOf(), stillOffered: () => true, emit: () => {}, ask: async (a) => { cards.push(a); return 'Cancel'; } });
  }
  assert.equal(cards.length, 3);
  assert.deepEqual(cards[0].recommend, rec('Confirm', 'Yes, do it'));
  assert.deepEqual(cards[1].recommend, rec('Cancel', 'No, leave it'));
  assert.equal(cards[2].recommend, null);
});

test('disk_space: the card carries recommend for yes, no and null', async () => {
  const items = [{ id: 'aaaa1111aaaa1111', category: 'temp', label: 'temp', path: '/tmp/hub-leftover', bytes: 5e6, ageDays: 2, mtimeMs: 0 }];
  const ds = { scan: () => ({ items, categories: [{ category: 'temp', label: 'Temporary files', bytes: 5e6, items: 1 }], notSafe: [], totals: { safeBytes: 5e6 }, approx: false }), remove: () => ({ removed: [], failed: [], freedBytes: 0 }), emptyRemoved: () => ({ removed: [], failed: [], freedBytes: 0 }) };
  const tool = L('disk-space-tool').createDiskSpaceTool({ diskSpace: () => ds });
  const cards = [];
  for (const g of GIVEN) {
    await tool.run({ action: 'remove', ids: ['aaaa1111aaaa1111'], reason: REASON, ...g }, { agentName: 'maestro', turn: turnOf(), stillOffered: () => true, ask: async (a) => { cards.push(a); return 'Cancel'; } });
  }
  assert.equal(cards.length, 3);
  assert.deepEqual(cards[0].recommend, rec('Confirm', 'Yes, remove them'));
  assert.deepEqual(cards[1].recommend, rec('Cancel', 'No, leave them'));
  assert.equal(cards[2].recommend, null);
});

test('net_share: the card carries recommend for yes (Confirm shown as Share), no (Cancel shown as Leave as is) and null', async () => {
  const shares = L('net/shares');
  const st = L('net/share-tool');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-net-share-'));
  after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }]);
  shares.setDirForTests(dir);
  st.setLogDirForTests(null);
  const LINK = { id: 'lake-house-01', name: 'Lake house', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
  shares.saveLink(LINK); shares.setShare(LINK.id, {});
  const tool = st.createShareTool({ now: () => 1000000, notify: () => {}, agentLabel: (n) => n });
  const cards = [];
  for (const g of GIVEN) {
    await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', reason: REASON, ...g }, { agentName: 'lead', personKey: 'owner-1', stillOffered: () => true, ask: async (a) => { cards.push(a); return 'Cancel'; } });
  }
  assert.equal(cards.length, 3);
  assert.deepEqual(cards[0].recommend, rec('Confirm', 'Share'));
  assert.deepEqual(cards[1].recommend, rec('Cancel', 'Leave as is'));
  assert.equal(cards[2].recommend, null);
});

// mail_send: a recipient not on the approved list (a stand-in mailbox)
function fakeService({ sent = [] } = {}) {
  return {
    store: { hasMailbox: () => true, modeOf: () => 'send', capOf: () => 50, sentToday: () => 0, reservedCount: () => 0, reserveSend: () => ({ ok: true, id: 'r1' }), releaseSend: () => true, ccOf: () => [], isApproved: () => false, logSend: () => {}, nextReset: () => ({ stamp: 'tomorrow' }), genOf: () => 1, identityNow: () => 'box:agent-a', addressOf: () => 'mailbox-a@example.com', statusOf: () => 'connected', unknownText: () => 'Delivery unknown' },
    gmail: { agentDisplay: () => 'Agent A', send: async (agent, m) => { sent.push(m); return { id: 'sent-1', address: 'mailbox-a@example.com', to: m.to, cc: m.cc || [] }; } },
  };
}
test('mail_send: the card carries recommend for yes (Send this one), no (Cancel) and null', async () => {
  const mailTools = L('agent-mail/tools');
  const outbox = L('agent-mail/outbox');
  const cards = [];
  const ctx = { forUser: String(admin.id), forName: 'Owner', adminOnly: true, waitWords: '10 minutes', deferred: false, ask: async (a) => { cards.push(a); return 'Cancel'; } };
  const svc = fakeService();
  for (const g of GIVEN) {
    await mailTools.runTool(mailTools.toolSpecs(() => svc).find((s) => s.name === 'mail_send'), { to: ['stranger@example.net'], subject: 'Quarterly numbers', text: 'body', ...g }, 'hazel', () => svc, ctx);
  }
  assert.equal(cards.length, 3);
  assert.equal(cards[0].kind, 'mail_send');
  assert.deepEqual(cards[0].recommend, rec(outbox.CARD_YES, outbox.CARD_YES));
  assert.deepEqual(cards[1].recommend, rec(outbox.CARD_NO, outbox.CARD_NO));
  assert.equal(cards[2].recommend, null);
  assert.deepEqual(cards[0].options, [outbox.CARD_NO, outbox.CARD_YES]);
});

// team_plan: one of the card's own buttons
function teamService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-team-plan-'));
  after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  const list = [
    { name: 'lead', display: 'Lead', category: 'primary', lead: true, model: 'm-top' },
    { name: 'studio', display: 'Studio', category: 'primary', model: 'm-top' },
    { name: 'builder', display: 'Builder', category: 'worker', model: 'm-strong' },
  ];
  return L('team-plan').createTeamPlan({
    pruneAlone: () => {}, agents: () => list, adminIds: new Set(['u-admin']), isVirtual: () => false,
    availableModels: async () => ['m-top', 'm-strong'], providerOf: () => 'anthropic',
    identitiesOf: (names) => new Map(names.map((n) => [n, `name:${n}`])),
    resolveModel: (m, avail) => (avail.includes(m) ? { model: m } : { error: 'no' }), validName: (n) => /^[a-z][a-z0-9_-]{0,31}$/.test(n),
    updateField: async () => ({ success: true }), setModel: async () => ({ success: true }), notifyTeam: () => {}, published: () => {}, push: { notify: () => {} },
    writeRecord: () => 'ok', auditFile: path.join(dir, 'log.jsonl'), now: () => 0,
  });
}
test('team_plan: the card carries recommend for each of its buttons the agent names, and null when it names none or something else', async () => {
  const svc = teamService();
  const run = async (extra, setup) => {
    let card = null;
    await svc.runPlan({ for: 'studio', summary: 'A builder helps the studio', lines: [{ agent: 'builder', reports_to: 'studio', why: 'long work' }], ...extra },
      { lead: 'lead', turnOf: () => 't1', stillAllowed: () => true, forUser: 'u-admin', setup, ask: async (a) => { card = a; return { choice: 'Not now', checked: [] }; } });
    return card;
  };
  assert.deepEqual((await run({ recommend: 'Do it', recommend_why: WHY })).recommend, rec('Do it', 'Do it'));
  assert.deepEqual((await run({ recommend: 'Not now', recommend_why: WHY })).recommend, rec('Not now', 'Not now'));
  assert.deepEqual((await run({ recommend: 'change something', recommend_why: WHY })).recommend, rec('Change something', 'Change something'), 'matched without regard to case');
  assert.equal((await run({})).recommend, null);
  assert.equal((await run({ recommend: 'yes', recommend_why: WHY })).recommend, null, 'yes is not one of the buttons');
});

// deep_research: the card's recommend points at the Yes button of the level the agent suggested
test('deep_research: cardFor carries recommend for quick and thorough (the " Recommended." text stays) and null when none', () => {
  const R = L('research');
  const q = R.cardFor('openai/gpt-5.6', { recommend: 'quick', recommendWhy: WHY, alwaysLevel: 'quick' });
  assert.deepEqual(q.recommend, rec('Yes, quick', 'Yes, quick'));
  assert.match(q.descriptions[0], / Recommended\.$/);
  assert.doesNotMatch(q.descriptions[1], /Recommended\./);
  const t = R.cardFor('openai/gpt-5.6', { recommend: 'thorough', recommendWhy: WHY, alwaysLevel: 'quick' });
  assert.deepEqual(t.recommend, rec('Yes, thorough', 'Yes, thorough'));
  assert.match(t.descriptions[1], / Recommended\./);
  assert.equal(R.cardFor('openai/gpt-5.6', { alwaysLevel: 'quick' }).recommend, null);
  assert.equal(R.cardFor('openai/gpt-5.6', { recommend: 'no', alwaysLevel: 'quick' }).recommend, null);
  assert.equal(R.cardFor('openai/gpt-5.6', { recommend: 'quick', alwaysLevel: 'quick' }).recommend.why, '', 'no why given: empty, nothing invented');
});

// ── tools whose card is raised in lib/sdk-chat (the real card code runs) ──────────────────────────────────────────────────

async function cardFrom(res, fn) {
  const done = fn();
  const ev = await until(() => questionsOf(res)[0]);
  assert.ok(ev, 'the card went out');
  return { ev, finish: async (answer) => { sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: answer }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id }); return done; } };
}
const leadTurn = () => { startTurn('maestro'); TP.ownerTurnAgents.add('maestro'); };
const leadDone = () => { TP.ownerTurnAgents.delete('maestro'); S.turnRegistry.delete('maestro'); };

test('behaviour_change on: the card carries recommend for yes (Turn on), no (Leave as is) and null; with none given it uses the change\'s stored advice', async () => {
  const bs = L('behaviour-switch').getBehaviourSwitch();
  const real = bs.recommendationOf;
  leadTurn();
  try {
    const base = { action: 'on', id: 'work-check-ins', reason: REASON };
    const ask = async (extra, stored) => {
      bs.recommendationOf = () => stored;
      const res = fakeRes();
      const { ev, finish } = await cardFrom(res, () => TP.runBehaviourSwitch('maestro', res, { ...base, ...extra }, 0, null));
      await finish('Leave as is');
      return ev;
    };
    assert.deepEqual((await ask({ recommend: 'yes', recommend_why: WHY }, null)).recommend, rec('Turn on', 'Turn on'));
    assert.deepEqual((await ask({ recommend: 'no', recommend_why: WHY }, null)).recommend, rec('Leave as is', 'Leave as is'));
    assert.deepEqual((await ask({ recommend: 'on', recommend_why: WHY }, null)).recommend, rec('Turn on', 'Turn on'), 'on, read against the action, is yes');
    assert.equal((await ask({}, null)).recommend, null, 'none given and none stored: no recommendation');
    // the agent's own words win over the stored advice
    assert.deepEqual((await ask({ recommend: 'no', recommend_why: WHY }, { recommend: 'on', why: 'Stored.' })).recommend, rec('Leave as is', 'Leave as is'));
    // none given: the stored advice (on -> the Turn on button; off -> Leave as is), with its own why
    assert.deepEqual((await ask({}, { recommend: 'on', why: 'It keeps you posted.' })).recommend, rec('Turn on', 'Turn on', 'It keeps you posted.'));
    assert.deepEqual((await ask({}, { recommend: 'off', why: 'It costs more than it helps.' })).recommend, rec('Leave as is', 'Leave as is', 'It costs more than it helps.'));
  } finally { bs.recommendationOf = real; leadDone(); }
});

test('behaviour_change: recommendationOf reads the stored advice (review advice or the template default) from the list, and forBehaviour maps it onto the card\'s buttons', () => {
  const sw = L('behaviour-switch').createBehaviourSwitch({
    changes: () => ({ list: () => [{ id: 'a', title: 'A', state: 'off', leadMay: true, recommend: 'on', recommendWhy: 'Good.' }, { id: 'b', title: 'B', state: 'off', leadMay: true }, { id: 'c', title: 'C', state: 'off', leadMay: true, recommend: 'maybe' }] }),
    auditFile: path.join(inst.data, 'rc-behaviour-log.jsonl'),
  });
  assert.deepEqual(sw.recommendationOf('a'), { recommend: 'on', why: 'Good.' });
  assert.equal(sw.recommendationOf('b'), null);
  assert.equal(sw.recommendationOf('c'), null);
  assert.equal(sw.recommendationOf('zzz'), null);
  const A = L('recommend-args');
  assert.deepEqual(A.forBehaviour({}, { action: 'off', yesLabel: 'Turn off', stored: { recommend: 'off', why: 'W' } }), rec('Turn off', 'Turn off', 'W'));
  assert.deepEqual(A.forBehaviour({}, { action: 'off', yesLabel: 'Turn off', stored: { recommend: 'on', why: 'W' } }), rec('Leave as is', 'Leave as is', 'W'));
  assert.equal(A.forBehaviour({ recommend: 'maybe' }, { action: 'on', yesLabel: 'Turn on', stored: { recommend: 'on', why: 'W' } }), null, 'an unusable value from the agent is not replaced by the stored one');
});

test('model_offer switch: the card carries recommend for yes (Switch), no (Leave as is) and null', async () => {
  const mo = L('model-offer-switch');
  const realCreate = mo.createModelOfferSwitch;
  mo.createModelOfferSwitch = () => ({ switchTo: async ({ confirm }) => { const yes = await confirm('Maestro wants to switch Hazel to a newer model. Switch?', 'Switch'); if (!yes) throw new Error('The owner didn\'t confirm, so nothing changed.'); return { name: 'hazel', to: 'm-new' }; } });
  leadTurn();
  try {
    const ask = async (extra) => {
      const res = fakeRes();
      const { ev, finish } = await cardFrom(res, () => TP.runModelOffer('maestro', res, { action: 'switch', agent: 'hazel', reason: REASON, ...extra }, 0, null));
      await finish('Leave as is');
      return ev;
    };
    assert.deepEqual((await ask({ recommend: 'yes', recommend_why: WHY })).recommend, rec('Switch', 'Switch'));
    assert.deepEqual((await ask({ recommend: 'no', recommend_why: WHY })).recommend, rec('Leave as is', 'Leave as is'));
    assert.equal((await ask({})).recommend, null);
  } finally { mo.createModelOfferSwitch = realCreate; leadDone(); }
});

test('connector_access: the card carries recommend for yes (Allow / Remove access), no (Don\'t allow / Keep access) and null', async () => {
  const ca = L('connector-access');
  const realGet = ca.getConnectorAccess;
  const one = (label) => async ({ confirm }) => { await confirm(`Maestro wants to ${label}.`, label === 'grant' ? 'Allow' : 'Remove access'); return { agents: [] }; };
  ca.getConnectorAccess = () => ({ list: () => [], grant: one('grant'), revoke: one('revoke') });
  leadTurn();
  try {
    const ask = async (action, extra) => {
      const res = fakeRes();
      const { ev, finish } = await cardFrom(res, () => TP.runConnectorAccess('maestro', res, { action, connector: 'notes', agent: 'hazel', reason: REASON, ...extra }, 0, null));
      await finish(action === 'grant' ? 'Don\'t allow' : 'Keep access');
      return ev;
    };
    assert.deepEqual((await ask('grant', { recommend: 'yes', recommend_why: WHY })).recommend, rec('Allow', 'Allow'));
    assert.deepEqual((await ask('grant', { recommend: 'no', recommend_why: WHY })).recommend, rec('Don\'t allow', 'Don\'t allow'));
    assert.equal((await ask('grant', {})).recommend, null);
    assert.deepEqual((await ask('revoke', { recommend: 'yes', recommend_why: WHY })).recommend, rec('Remove access', 'Remove access'));
    assert.deepEqual((await ask('revoke', { recommend: 'no', recommend_why: WHY })).recommend, rec('Keep access', 'Keep access'));
    assert.equal((await ask('revoke', {})).recommend, null);
  } finally { ca.getConnectorAccess = realGet; leadDone(); }
});

test('team_set: the card carries recommend for yes (Set them), no (Leave as is) and null', async () => {
  leadTurn();
  try {
    const ask = async (extra) => {
      const res = fakeRes();
      const { ev, finish } = await cardFrom(res, () => TP.runTeamSet('maestro', res, { lines: [{ agent: 'hazel', reports_to: 'maestro' }], reason: REASON, ...extra }, 0, null));
      await finish('Leave as is');
      return ev;
    };
    assert.deepEqual((await ask({ recommend: 'yes', recommend_why: WHY })).recommend, rec('Set them', 'Set them'));
    assert.deepEqual((await ask({ recommend: 'no', recommend_why: WHY })).recommend, rec('Leave as is', 'Leave as is'));
    assert.equal((await ask({})).recommend, null);
  } finally { leadDone(); }
});

test('ask_user: recommend is one of the agent\'s own option texts; unknown, missing or a raw object gives null; the why is cut at 200 characters', async () => {
  const run = async (extra) => {
    const res = fakeRes();
    const t = sdk.__forOwner.getWorkspaceTools('hazel', res, 0, false, null).find((x) => x.name === 'ask_user');
    const p = t.handler({ question: 'Which colour?', options: ['Green', 'Blue'], reason: 'To paint the shed.', ...extra });
    const ev = await until(() => questionsOf(res)[0]);
    assert.ok(ev, 'the card went out');
    sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Green' }, agent: 'hazel' }, {});
    await p;
    return ev;
  };
  assert.deepEqual((await run({ recommend: 'Blue', recommend_why: WHY })).recommend, rec('Blue', 'Blue'));
  assert.deepEqual((await run({ recommend: ' blue ', recommend_why: WHY })).recommend, rec('Blue', 'Blue'), 'matched without regard to case or spaces; the option\'s own spelling is kept');
  assert.equal((await run({ recommend: 'Red', recommend_why: WHY })).recommend, null, 'not one of the options');
  assert.equal((await run({})).recommend, null);
  assert.equal((await run({ recommend: { choice: 'Green', why: 'raw' } })).recommend, null, 'the agent cannot hand over the card\'s recommend object');
  const long = await run({ recommend: 'Green', recommend_why: 'word '.repeat(80) });
  assert.ok(long.recommend.why.length <= 200 && long.recommend.why.endsWith('…'), 'cut at a word boundary with an ellipsis');
});

test('deep_research card through the real card code: the event carries recommend pointing at the recommended Yes button', async () => {
  const R = L('research');
  const res = fakeRes();
  const p = sdk.__askUser.runAskUser('hazel', res, { ...R.cardFor('openai/gpt-5.6', { recommend: 'thorough', recommendWhy: WHY, alwaysLevel: 'quick' }), kind: 'deep_research', forUser: admin.id, reason: REASON, reasonFrom: 'agent' });
  const ev = await until(() => questionsOf(res)[0]);
  assert.ok(ev);
  assert.deepEqual(ev.recommend, rec('Yes, thorough', 'Yes, thorough'));
  sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'No' }, agent: 'hazel' }, { isAdmin: true, personKey: admin.id });
  await p;
});
