'use strict';
// runAskUser carries a cleaned `recommend` ({ choice, label, why } or null) in the stream event, the hub event and the remembered
// question; an agent's raw `recommend` is stripped by agentAskArgs. Runs against a throwaway install copy (no real data/, no model).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('rec-card-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json'] });
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'agent-a', model: 'openai/gpt-5.6', display: 'Agent A', category: 'specialist', owner: admin.id },
]));
const sdk = L('sdk-chat');
const bus = L('hub-events').events;
const { runAskUser, pendingQuestions } = sdk.__askUser;
const { agentAskArgs } = sdk.__teamPlan;
fs.mkdirSync(path.join(inst.data, 'conversations'), { recursive: true });
after(() => { pendingQuestions.clear(); });

function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch {} } return out; } };
}
const questionsOf = (res) => res.events().map((e) => e.gateway).filter((g) => g && g.type === 'ask_user_question');
const tick = () => new Promise((r) => setImmediate(r));

async function ask(args, answer) {
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  const res = fakeRes();
  try {
    const p = runAskUser('agent-a', res, { question: 'Go ahead?', reason: 'Because sam asked.', ...args });
    await tick();
    const [ev] = questionsOf(res);
    assert.ok(ev, 'the stream event went out');
    const hub = seen.find((e) => e.request_id === ev.request_id);
    const remembered = bus.questionFor('agent-a');
    sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: answer }, agent: 'agent-a' }, { isAdmin: true, personKey: admin.id });
    await p;
    return { ev, hub, remembered };
  } finally { off(); }
}

test('a recommend on a generic card is cleaned against its options and reaches the stream event, the hub event and the remembered question', async () => {
  const { ev, hub, remembered } = await ask({ options: ['Green', 'Blue'], recommend: { choice: '  blue ', label: 'ignored', why: 'It   is\ncalmer.' } }, 'Blue');
  const want = { choice: 'Blue', label: 'Blue', why: 'It is calmer.' };
  assert.deepEqual(ev.recommend, want);
  assert.deepEqual(hub.recommend, want);
  assert.deepEqual(remembered.recommend, want);
});

test('no recommend, a choice that is not an option, or a bad shape: recommend is null (nothing is invented)', async () => {
  assert.strictEqual((await ask({ options: ['Green', 'Blue'] }, 'Green')).ev.recommend, null);
  assert.strictEqual((await ask({ options: ['Green', 'Blue'], recommend: { choice: 'Red', why: 'x' } }, 'Green')).ev.recommend, null);
  assert.strictEqual((await ask({ options: ['Green', 'Blue'], recommend: 'Blue' }, 'Green')).ev.recommend, null);
});

test('a fixed change card: Confirm / Cancel show the change words as the label; why is cut at 200', async () => {
  const change = { name: 'Thing', agent: 'agent-a', before: 'off', after: 'on', meaning: 'x', yesLabel: 'Yes, change it', noLabel: 'No, leave it' };
  const { ev } = await ask({ fixed: true, change, kind: 'change_setting', options: ['Confirm', 'Cancel'], recommend: { choice: 'cancel', why: 'word '.repeat(80) } }, 'Cancel');
  assert.equal(ev.recommend.choice, 'Cancel');
  assert.equal(ev.recommend.label, 'No, leave it');
  assert.ok(ev.recommend.why.length <= 200 && ev.recommend.why.endsWith('…'));
});

test('a choicesOnly card keeps its option text as the choice', async () => {
  const { ev } = await ask({ choicesOnly: true, kind: 'behaviour_change', options: ['Leave as is', 'Turn on'], yesLabel: 'Turn on', recommend: { choice: 'Turn on', why: 'Saves sam time.' } }, 'Leave as is');
  assert.deepEqual(ev.recommend, { choice: 'Turn on', label: 'Turn on', why: 'Saves sam time.' });
});

test('agentAskArgs strips an agent\'s raw recommend (the hub builds it from the tool\'s own arguments)', () => {
  const a = agentAskArgs({ question: 'Q?', options: ['A', 'B'], recommend: { choice: 'A', why: 'x' }, reason: 'r' });
  assert.equal('recommend' in a, false);
  assert.equal(a.question, 'Q?');
  assert.deepEqual(a.options, ['A', 'B']);
});
