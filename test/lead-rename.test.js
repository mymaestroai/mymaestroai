'use strict';
// The lead can rename an admin's own agent (OPT-0002, at once, with Undo), set its icon (OPT-0045), set its starting voice speed (OPT-0032,
// at once) and its thinking effort (OPT-0057, a confirm card); a member's agent stays on its screen; OPT-0080 stays screen-only;
// every per-agent record's door link opens that agent's card at its row.
// Runs against a throwaway install copy (test/helpers/isolated-install.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('lead-rename-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const tool = L('settings-tool');
const journal = L('settings-journal');
const records = L('settings-records');
const hubEvents = L('hub-events');
const auth = L('auth').getAuth();
const AGENTS_FILE = path.join(inst.data, 'agents.json');

const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
const BASE = [
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true, owner: admin.id },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel', category: 'specialist', owner: admin.id },
  { name: 'dana', model: 'openai/gpt-5.6', display: 'Dana', category: 'specialist', owner: admin.id },
  { name: 'plain', model: 'openai/gpt-5.6', category: 'specialist', owner: admin.id },
  { name: 'samagent', model: 'openai/gpt-5.6', display: 'Samagent', category: 'specialist', owner: sam.id },
];
const reset = () => fs.writeFileSync(AGENTS_FILE, JSON.stringify(JSON.parse(JSON.stringify(BASE))));
const agentOf = (n) => JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).find((a) => a.name === n);
const NAME = 'OPT-0002', ICON = 'OPT-0045', SPEED = 'OPT-0032', EFFORT = 'OPT-0057', ENVKEEP = 'OPT-0080';
const adminP = { id: String(admin.id), isAdmin: true, user: admin };

const published = [];
const origPublish = hubEvents.events.publish.bind(hubEvents.events);
hubEvents.events.publish = (type, data, opts) => { published.push({ type, data }); return origPublish(type, data, opts); };

let n = 0;
function turn(over = {}) { return { turnId: `lr-t${++n}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over }; }
// typed: the person's own words; an exact command ("Set the display name to Helper") is what lets a change go through at once, any free
// text or emoji value takes the card (intentFor); the class stays 'once' either way.
async function run(args, { answer = 'Confirm', typed = '' } = {}) {
  const cards = [];
  const st = tool.createSettingsTool();
  const ctx = {
    agentName: 'maestro', turn: turn({ typed }), stillOffered: () => true, emit: () => {}, onAgentChanged: null,
    ask: async (a) => { cards.push(a); return answer; },
  };
  const out = await st.run(args, ctx);
  return { out, cards, st };
}
const lastEntry = (rec) => journal.list({ limit: 500 }).find((e) => e.record === rec);
const restoreOf = (e) => journal.restore(e.id, { user: admin.id, isAdmin: true, isAdminSession: true });

test('the records: OPT-0002 and OPT-0032 apply, OPT-0057 confirm; the screen-only ones stay screen or none', () => {
  assert.equal(records.byId(NAME).lead, 'apply');
  assert.equal(records.byId(ICON).lead, 'apply');
  assert.equal(records.byId(SPEED).lead, 'apply');
  assert.equal(records.byId(EFFORT).lead, 'confirm');
  assert.equal(records.byId(ENVKEEP).lead, 'screen');
  for (const id of ['OPT-0006', 'OPT-0007', 'OPT-0008', 'OPT-0009', 'OPT-0010', 'OPT-0011', 'OPT-0012', 'OPT-0013', 'OPT-0016', 'OPT-0055']) {
    assert.notEqual(records.byId(id).lead, 'apply', id);
    assert.notEqual(records.byId(id).lead, 'confirm', id);
  }
});

test('rename: an admin\'s own agent, at once; the store changes, agent_updated fires, Undo restores the old name', async () => {
  reset(); published.length = 0;
  const st = tool.createSettingsTool();
  assert.equal(st.classOf(records.byId(NAME), adminP, 'hazel'), 'once');
  const { out, cards } = await run({ action: 'set', setting: NAME, agent: 'hazel', value: 'Helper', reason: 'asked' }, { typed: 'Set the name shown in the list to Helper for hazel' });
  assert.match(out, /^Changed /, out);
  assert.equal(cards.length, 0, 'at once: no card');
  assert.equal(agentOf('hazel').display, 'Helper');
  assert.ok(published.some((p) => p.type === 'agent_updated' && p.data.agent === 'hazel' && p.data.display === 'Helper'), 'agent_updated published');
  const e = lastEntry(NAME);
  assert.equal(e.who.kind, 'lead');
  assert.equal(e.restorable, true);
  assert.equal(restoreOf(e).ok, true);
  assert.equal(agentOf('hazel').display, 'Hazel');
});

test('rename: Undo removes the shown name when there was none before', async () => {
  reset();
  assert.equal(agentOf('plain').display, undefined);
  const { out } = await run({ action: 'set', setting: NAME, agent: 'plain', value: 'Plain Jane', reason: 'asked' });
  assert.match(out, /^Changed /, out);
  assert.equal(agentOf('plain').display, 'Plain Jane');
  assert.equal(restoreOf(lastEntry(NAME)).ok, true);
  assert.equal(agentOf('plain').display, undefined);
});

test('rename: Undo of a shown-name change is refused when another agent has taken the name since; a clean Undo still works', async () => {
  reset();
  const ag = L('agents');
  // scout is shown as Navigator; scribe is shown as Scribe
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(JSON.parse(JSON.stringify(BASE)).concat([
    { name: 'scout', model: 'openai/gpt-5.6', display: 'Navigator', category: 'specialist', owner: admin.id },
    { name: 'scribe', model: 'openai/gpt-5.6', display: 'Scribe', category: 'specialist', owner: admin.id },
  ])));
  ag.getAgentsSync(true);   // the roster was written behind the cache's back: read it fresh
  // 1) scout: Navigator -> Guide (this change will be undone later)
  const first = await run({ action: 'set', setting: NAME, agent: 'scout', value: 'Guide', reason: 'asked' }, { typed: 'Set the name shown in the list to Guide for scout' });
  assert.match(first.out, /^Changed /, first.out);
  assert.equal(agentOf('scout').display, 'Guide');
  // 2) in the meantime scribe takes the old name
  const take = await run({ action: 'set', setting: NAME, agent: 'scribe', value: 'Navigator', reason: 'asked' }, { typed: 'Set the name shown in the list to Navigator for scribe' });
  assert.match(take.out, /^Changed /, take.out);
  assert.equal(agentOf('scribe').display, 'Navigator');
  // 3) undo the first change: scribe is now shown as Navigator, so the Undo is refused and scout stays Guide
  const scoutEntry = journal.list({ limit: 500 }).find((e) => e.record === NAME && e.key === 'agents.scout.display');
  assert.ok(scoutEntry, 'the journal kept scout\'s change');
  const r = journal.restore(scoutEntry.id, { user: admin.id, isAdmin: true, isAdminSession: true });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /another agent is already shown as/);
  assert.equal(agentOf('scout').display, 'Guide');
  assert.equal(agentOf('scribe').display, 'Navigator');
  // direct restore path (lib/settings-apply restoreAgentField -> updateAgentFieldSync restoring) is refused too
  const sa = L('settings-apply');
  const r2 = sa.restoreAgentField('scout', 'display', 'Navigator', { user: admin.id, isAdmin: true, isAdminSession: true });
  assert.equal(r2.ok, false);
  assert.match(String(r2.error), /another agent is already shown as/);
  assert.equal(agentOf('scout').display, 'Guide');
  // no clash: scribe gives the name back, then the Undo of scout's change works (the first entry's before-state is display: 'Navigator')
  const give = await run({ action: 'set', setting: NAME, agent: 'scribe', value: 'Scribe', reason: 'asked' }, { typed: 'Set the name shown in the list to Scribe for scribe' });
  assert.match(give.out, /^Changed /, give.out);
  assert.equal(agentOf('scribe').display, 'Scribe');
  const clean = journal.restore(scoutEntry.id, { user: admin.id, isAdmin: true, isAdminSession: true });
  assert.equal(clean.ok, true);
  assert.equal(agentOf('scout').display, 'Navigator');
});

test('rename: another agent already shown by that name is refused with the uniqueness words; too long and markup are refused', async () => {
  reset();
  const twin = await run({ action: 'set', setting: NAME, agent: 'hazel', value: 'dana', reason: 'asked' });
  assert.doesNotMatch(twin.out, /^Changed /);
  assert.match(twin.out, /another agent is already shown as "Dana"/);
  assert.equal(agentOf('hazel').display, 'Hazel');
  const tooLong = await run({ action: 'set', setting: NAME, agent: 'hazel', value: 'x'.repeat(41), reason: 'asked' });
  assert.doesNotMatch(tooLong.out, /^Changed /);
  assert.match(tooLong.out, /1 to 40 characters/);
  const markup = await run({ action: 'set', setting: NAME, agent: 'hazel', value: 'Haz<b>el', reason: 'asked' });
  assert.doesNotMatch(markup.out, /^Changed /);
  assert.equal(agentOf('hazel').display, 'Hazel');
  // its own name again is not a twin
  const same = await run({ action: 'set', setting: NAME, agent: 'hazel', value: 'HAZEL', reason: 'asked' });
  assert.match(same.out, /^Changed |already/, same.out);
});

test('rename: a member\'s agent is not changed (screen); a member person is not either', async () => {
  reset();
  const st = tool.createSettingsTool();
  const samP = { id: String(sam.id), isAdmin: false, user: sam };
  for (const id of [NAME, ICON, SPEED, EFFORT]) {
    assert.equal(st.classOf(records.byId(id), adminP, 'samagent'), 'screen', `${id}: a member's agent`);
    // a member person on an admin's agent: the class is the record's, but the write itself is refused (settings-apply check)
    const c = L('settings-apply').check({ record: records.byId(id), value: id === SPEED ? 1.25 : id === EFFORT ? 'high' : id === ICON ? '🦊' : 'Zed', agent: 'hazel', user: sam.id, isAdmin: false });
    assert.equal(c.ok, false, `${id}: a member person on an admin's agent`);
  }
  const { out } = await run({ action: 'set', setting: NAME, agent: 'samagent', value: 'Renamed', reason: 'asked' });
  assert.doesNotMatch(out, /^Changed /);
  assert.equal(agentOf('samagent').display, 'Samagent');
});

test('the PATCH route\'s field list is unchanged: display and icon are written by the lead\'s tool only', () => {
  const ag = L('agents');
  assert.ok(!ag.AGENT_PATCH_FIELDS.includes('display'));
  assert.ok(!ag.AGENT_PATCH_FIELDS.includes('icon'));
  reset();
  ag.updateAgentFieldSync('hazel', { display: 'Sneaky' }, {});   // no lead flag: ignored, as before
  assert.equal(agentOf('hazel').display, 'Hazel');
});

test('icon: one emoji at once, with Undo; two emoji are refused', async () => {
  reset();
  const st = tool.createSettingsTool();
  assert.equal(st.classOf(records.byId(ICON), adminP, 'hazel'), 'once');
  const ok = await run({ action: 'set', setting: ICON, agent: 'hazel', value: '🦊', reason: 'asked' });
  assert.match(ok.out, /^Changed /, ok.out);
  assert.equal(ok.cards.length, 1, 'an emoji is not an exact typed command, so the class "once" still shows the card (intentFor)');
  assert.equal(agentOf('hazel').icon, '🦊');
  const two = await run({ action: 'set', setting: ICON, agent: 'hazel', value: '🦊🐻', reason: 'asked' });
  assert.doesNotMatch(two.out, /^Changed /);
  assert.equal(agentOf('hazel').icon, '🦊');
  assert.equal(restoreOf(lastEntry(ICON)).ok, true);
  assert.notEqual(agentOf('hazel').icon, '🦊');
});

test('voice speed: at once, in steps of 0.05 from 0.75 to 1.5; Undo removes it; others refused', async () => {
  reset();
  const st = tool.createSettingsTool();
  assert.equal(st.classOf(records.byId(SPEED), adminP, 'hazel'), 'once');
  const ok = await run({ action: 'set', setting: SPEED, agent: 'hazel', value: 1.25, reason: 'asked' }, { typed: 'Set the voice speed to 1.25 for hazel' });
  assert.match(ok.out, /^Changed /, ok.out);
  assert.equal(ok.cards.length, 0);
  assert.equal(agentOf('hazel').voiceDefaults.voiceSpeed, 1.25);
  for (const bad of [2, 0.5, 1.07, 'fast']) {
    const r = await run({ action: 'set', setting: SPEED, agent: 'hazel', value: bad, reason: 'asked' });
    assert.doesNotMatch(r.out, /^Changed /, String(bad));
  }
  assert.equal(agentOf('hazel').voiceDefaults.voiceSpeed, 1.25);
  assert.equal(restoreOf(lastEntry(SPEED)).ok, true);
  assert.ok(!agentOf('hazel').voiceDefaults || agentOf('hazel').voiceDefaults.voiceSpeed === undefined);
});

test('thinking effort: a confirm card; only the levels the model offers; Cancel changes nothing', async () => {
  reset();
  const st = tool.createSettingsTool();
  assert.equal(st.classOf(records.byId(EFFORT), adminP, 'hazel'), 'confirm');
  const cancelled = await run({ action: 'set', setting: EFFORT, agent: 'hazel', value: 'high', reason: 'asked' }, { answer: 'Cancel' });
  assert.match(cancelled.out, /^Not changed/);
  assert.equal(cancelled.cards.length, 1);
  assert.equal(agentOf('hazel').effort, undefined);
  const ok = await run({ action: 'set', setting: EFFORT, agent: 'hazel', value: 'high', reason: 'asked' });
  assert.match(ok.out, /^Changed /, ok.out);
  assert.equal(agentOf('hazel').effort, 'high');
  const ultra = await run({ action: 'set', setting: EFFORT, agent: 'hazel', value: 'ultra', reason: 'asked' });
  assert.doesNotMatch(ultra.out, /^Changed /);
  assert.equal(agentOf('hazel').effort, 'high');
});

test('settings its commands keep (OPT-0080) is still screen-only', async () => {
  reset();
  const st = tool.createSettingsTool();
  assert.equal(st.classOf(records.byId(ENVKEEP), adminP, 'hazel'), 'screen');
  const { out } = await run({ action: 'set', setting: ENVKEEP, agent: 'hazel', value: ['FOO'], reason: 'asked' });
  assert.doesNotMatch(out, /^Changed /);
  assert.equal(agentOf('hazel').envKeep, undefined);
});

test('doorLink: a per-agent record with an agent always opens the agent card at its row; without an agent null; a non per-agent record unchanged', () => {
  const st = tool.createSettingsTool();
  const sam1 = { name: 'sam', display: 'Sam' };
  assert.equal(st.doorLink(records.byId(NAME), sam1), "[Open Sam's settings](/#agent-card=sam&row=OPT-0002)");
  assert.equal(st.doorLink(records.byId(NAME), null), null);
  assert.equal(st.doorLink(records.byId(SPEED), sam1), "[Open Sam's settings](/#agent-card=sam&row=OPT-0032)");
  const plain = records.all().find((r) => !/per-agent/.test(String(r.scope || '')) && !r.mergedInto && r.kind === 'setting');
  assert.equal(st.doorLink(plain, sam1), `[Open ${plain.name}](/#settings-for=${plain.id})`);
});
