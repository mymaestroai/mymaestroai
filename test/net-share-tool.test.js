'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
require.cache[settingsPath] = {
  id: settingsPath, filename: settingsPath, loaded: true,
  exports: { getSetting: (k, d) => d },
};

const shares = require('../lib/net/shares.js');
require('../lib/net/accounts.js');
const removal = require('../lib/net/removal.js');
const st = require('../lib/net/share-tool.js');
const { classify, cardFor, finalClass, LIMIT_BOUND, createShareTool, describeLink } = st;

shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }, { name: 'clerk' }]);
const LABELS = { helper: 'Helper', scout: 'Scout', clerk: 'Clerk' };
const label = (n) => LABELS[n] || n;

let dir; let now = 1000000;
function fresh() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-share-tool-'));
  shares.setDirForTests(dir);
  st.setLogDirForTests(null);
  now = 1000000;
  removal.clearForTests();
  removal.setLogForTests(() => {});
}
const LINK = { id: 'lake-house-01', name: 'Lake house', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
function setup(share = {}, link = LINK) { shares.saveLink(link); shares.setShare(link.id, share); }
const norm = (raw) => { const v = shares.validateShare(raw, { checkAgents: false }); assert.ok(v.ok, v.error); v.share.limits = { ...shares.DEFAULT_LIMITS, ...v.share.limits }; return v.share; };
const NONE = norm({});
const H = { agent: 'helper' };

function makeTool(extra = {}) {
  const notes = [];
  const tool = createShareTool({ now: () => now, notify: (t, id) => notes.push({ t, id }), agentLabel: label, ...extra });
  return { tool, notes };
}
function ctxWith(answer, over = {}) {
  const asked = [];
  const ctx = {
    agentName: 'lead', personKey: 'owner-1', stillOffered: () => true,
    ask: async (a) => { asked.push(a); return typeof answer === 'function' ? answer(a) : answer; },
    ...over,
  };
  return { ctx, asked };
}
const logLines = () => { try { return fs.readFileSync(path.join(dir, 'share-changes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const storedShare = () => shares.sharesOf(LINK.id, { anyState: true });

// ---- classify ---------------------------------------------------------------------------------------------------

const withEntry = (e, rest = {}) => norm({ agents: [{ agent: 'helper', ...e }], ...rest });
const BASE = withEntry({});
const CLASS_TABLE = [
  ['identical', BASE, BASE, {}, 'same'],
  ['first share', NONE, BASE, { firstShare: true }, 'stepup'],
  ['new agent on a sharing link', BASE, norm({ agents: [H, { agent: 'scout' }] }), {}, 'confirm'],
  // work is offered now (a step-up card); only work with full knowledge is refused
  ['work level new', BASE, withEntry({ level: 'work' }), {}, 'stepup'],
  ['new agent at work', BASE, norm({ agents: [H, { agent: 'scout', level: 'work' }] }), {}, 'stepup'],
  ['new agent at work with full knowledge', BASE, norm({ agents: [H, { agent: 'scout', level: 'work', knowledge: 'full' }] }), {}, 'refused'],
  ['level raised to work on a full-knowledge agent', withEntry({ knowledge: 'full' }), withEntry({ level: 'work', knowledge: 'full' }), {}, 'refused'],
  ['knowledge raised to full on a work agent', withEntry({ level: 'work' }), withEntry({ level: 'work', knowledge: 'full' }), {}, 'refused'],
  ['answer -> look', BASE, withEntry({ level: 'look' }), {}, 'stepup'],
  ['look -> answer', withEntry({ level: 'look' }), BASE, {}, 'narrow'],
  ['new agent at look', BASE, norm({ agents: [H, { agent: 'scout', level: 'look' }] }), {}, 'stepup'],
  ['persona -> set', BASE, withEntry({ knowledge: 'set' }), {}, 'stepup'],
  ['persona -> full', BASE, withEntry({ knowledge: 'full' }), {}, 'stepup'],
  ['full -> set', withEntry({ knowledge: 'full' }), withEntry({ knowledge: 'set' }), {}, 'narrow'],
  ['set -> persona', withEntry({ knowledge: 'set' }), BASE, {}, 'narrow'],
  ['knowledgeSet item added', withEntry({ knowledge: 'set', knowledgeSet: ['a'] }), withEntry({ knowledge: 'set', knowledgeSet: ['a', 'b'] }), {}, 'stepup'],
  ['knowledgeSet item removed', withEntry({ knowledge: 'set', knowledgeSet: ['a', 'b'] }), withEntry({ knowledge: 'set', knowledgeSet: ['a'] }), {}, 'narrow'],
  ['connector added', BASE, withEntry({ connectors: ['calendar'] }), {}, 'stepup'],
  ['connector removed', withEntry({ connectors: ['calendar'] }), BASE, {}, 'narrow'],
  ['agent removed', norm({ agents: [H, { agent: 'scout' }] }), BASE, {}, 'narrow'],
  ['link limit lowered', BASE, norm({ agents: [H], limits: { rpm: 3 } }), {}, 'narrow'],
  ['link limit raised to its bound', BASE, norm({ agents: [H], limits: { rpm: 60 } }), {}, 'confirm'],
  ['link limit raised beyond its bound', BASE, norm({ agents: [H], limits: { rpm: 61 } }), {}, 'stepup'],
  ['entry limit unset -> set below link-wide', BASE, withEntry({ limits: { rpm: 2 } }), {}, 'narrow'],
  ['entry limit unset -> set above link-wide', BASE, withEntry({ limits: { rpm: 12 } }), {}, 'confirm'],
  ['entry limit unset -> set far above', BASE, withEntry({ limits: { rpm: 100 } }), {}, 'stepup'],
  ['entry limit lowered', withEntry({ limits: { rpm: 12 } }), withEntry({ limits: { rpm: 8 } }), {}, 'narrow'],
  ['cost bound', BASE, norm({ agents: [H], limits: { costPerDay: 10 } }), {}, 'confirm'],
  ['cost beyond bound', BASE, norm({ agents: [H], limits: { costPerDay: 10.5 } }), {}, 'stepup'],
  ['ownAgentsMax raised', BASE, norm({ agents: [H], ownAgentsMax: 2 }), {}, 'stepup'],
  ['ownAgentsMax lowered', norm({ agents: [H], ownAgentsMax: 3 }), norm({ agents: [H], ownAgentsMax: 1 }), {}, 'narrow'],
  ['grant turned on', BASE, norm({ agents: [H], ownAgentGrants: { web: true } }), {}, 'stepup'],
  ['grant turned off', norm({ agents: [H], ownAgentGrants: { send: true } }), BASE, {}, 'narrow'],
  ['model change', BASE, withEntry({ model: 'anthropic/claude-x' }), {}, 'confirm'],
  ['onBusy change', BASE, withEntry({ onBusy: 'reject' }), {}, 'confirm'],
  ['mixed narrow + stepup', withEntry({ connectors: ['mail'] }), withEntry({ connectors: ['calendar'] }), {}, 'stepup'],
  ['mixed narrow + confirm', withEntry({ level: 'look' }), withEntry({ level: 'answer', model: 'anthropic/claude-x' }), {}, 'confirm'],
  ['mixed stepup + refused', BASE, withEntry({ level: 'work', knowledge: 'full', connectors: ['calendar'] }), {}, 'refused'],   // work alone is a stepup now: refusal comes from work + full
];
test('classify: class table', () => {
  assert.ok(CLASS_TABLE.length >= 16);
  for (const [name, b, a, o, want] of CLASS_TABLE) assert.strictEqual(classify(b, a, o).cls, want, name);
});
test('classify: reasons in plain words', () => {
  assert.deepStrictEqual(classify(NONE, BASE, { firstShare: true }).why, ['first agent shared with this link', 'new agent: helper']);
  assert.ok(classify(BASE, withEntry({ level: 'look' })).why.includes('level look (it may look things up)'));
  assert.ok(classify(BASE, withEntry({ knowledge: 'full' })).why.includes('knowledge: everything it knows'));
  assert.ok(classify(BASE, withEntry({ connectors: ['calendar'] })).why.includes('connector added: calendar'));
  assert.ok(classify(BASE, norm({ agents: [H], limits: { rpm: 100 } })).why.includes('limit raised beyond 10 times the default: requests a minute 100'));
  // work is a step-up with its own words; work with full knowledge is refused
  assert.deepStrictEqual(classify(BASE, withEntry({ level: 'work' })).why, ["level work (it may run commands in a box on this computer: no network, only the link's folder and a read-only copy of what you share)"]);
  assert.ok(classify(BASE, withEntry({ level: 'work', knowledge: 'full' })).why.includes('Work with full knowledge is not offered yet.'));
});
test('LIMIT_BOUND is ten times the defaults and frozen; CARD_ONLY switch', () => {
  // every limit the tool can set (the run time, runTtlMs, is a share limit the tool does not set: refused in propose and narrow)
  for (const k of Object.keys(LIMIT_BOUND)) assert.strictEqual(LIMIT_BOUND[k], shares.DEFAULT_LIMITS[k] * 10, k);
  assert.deepStrictEqual(Object.keys(shares.DEFAULT_LIMITS).filter((k) => !(k in LIMIT_BOUND)), ['runTtlMs']);
  assert.ok(Object.isFrozen(LIMIT_BOUND));
  assert.strictEqual(st.CARD_ONLY, false);
  for (const c of ['same', 'narrow', 'confirm', 'stepup', 'refused']) assert.strictEqual(finalClass(c), c);
});

// ---- card text --------------------------------------------------------------------------------------------------

const LIMITS_LINE = "Limits: the link's limits";
const LQ = '"Lake house" (link lake-house-01)';
const LROW = (kind = 'another install') => `Lake house (${kind}, link lake-house-01)`;
const CHG = (name, before, after, details, yesLabel, stepUp) => ({ name, agent: null, before, after, meaning: `Nothing changes until you confirm.${stepUp ? ' Confirming asks for your password (and two-factor code).' : ''}`, details, restart: false, recordId: '', restartKind: '', yesLabel, noLabel: 'Leave as is' });
const CARD = (o) => ({ header: 'Sharing over MyMaestroNet', question: o.question, details: o.details, yesLabel: o.yesLabel || 'Share', stepUp: o.stepUp, change: CHG(o.name || `Sharing with "Lake house" (link lake-house-01)`, o.before, o.after, o.details, o.yesLabel || 'Share', o.stepUp) });
const WNG = 'It cannot change your agents or settings, see your other agents, reach your files, ask you anything or act on this computer outside its own box. It never gets wallet agents, agents kept to themselves or agents whose data stays on this computer.';
const DEFL = '6 requests a minute, 1 at a time, 200,000 tokens a day, $1 a day, a queue of 5, 25 MB per file';
const NOTE = 'Anything the shared agent can read may appear in its answers to the other side.';

test('card: first agent on a link', () => {
  const after = norm({ agents: [H] });
  const c = classify(NONE, after, { firstShare: true });
  const details = [
      { label: 'Link', value: LROW() },
      { label: 'May use: Helper (agent: helper)', value: ['What it may do: answer questions only', 'What it knows: its personality only (no Records, no memory)', 'Connectors: none', 'Model: its own model', 'When busy: waits in a queue', LIMITS_LINE].join('\n') },
      { label: 'Link limits', value: DEFL },
      { label: 'Will not get', value: WNG },
      { label: 'Note', value: NOTE },
      { label: 'Asked by', value: '"The owner wants Helper to plan trips with the Lake house people." (the lead\'s own words)' },
  ];
  assert.deepStrictEqual(cardFor({ link: LINK, before: NONE, after, cls: c.cls, reason: 'The owner wants Helper to plan trips with the Lake house people. More text here.', agentLabel: label }),
    CARD({ question: `Share Helper (agent: helper) with ${LQ}?`, details, before: 'nothing shared', after: 'Helper (agent: helper) (answer)', stepUp: false }));
});
test('card: existing share, Helper answer -> look with calendar', () => {
  const before = norm({ agents: [H] });
  const after = norm({ agents: [{ agent: 'helper', level: 'look', connectors: ['calendar'] }] });
  const c = classify(before, after, {});
  const details = [
      { label: 'Link', value: LROW() },
      { label: 'May use: Helper (agent: helper)', value: ['What it may do: answer questions only -> answer questions and look things up (read-only tools)', 'What it knows: its personality only (no Records, no memory)', 'Connectors: none -> "calendar"', 'Model: its own model', 'When busy: waits in a queue', LIMITS_LINE].join('\n') },
      { label: 'Link limits', value: DEFL },
      { label: 'Will not get', value: WNG },
      { label: 'Note', value: NOTE },
      { label: 'Asked by', value: 'no reason given' },
  ];
  assert.deepStrictEqual(cardFor({ link: LINK, before, after, cls: c.cls, reason: '', agentLabel: label }),
    CARD({ question: `Change what ${LQ} may use?`, details, before: 'Helper (agent: helper) (answer)', after: 'Helper (agent: helper) (look)', stepUp: false }));
});
test('card: a second agent with entry limit rpm 12', () => {
  const before = norm({ agents: [H] });
  const after = norm({ agents: [H, { agent: 'scout', limits: { rpm: 12 } }] });
  const c = classify(before, after, {});
  assert.strictEqual(c.cls, 'confirm');
  const details = [
      { label: 'Link', value: LROW('a device') },
      { label: 'May use: Scout (agent: scout)', value: ['What it may do: answer questions only', 'What it knows: its personality only (no Records, no memory)', 'Connectors: none', 'Model: its own model', 'When busy: waits in a queue', 'Limits: 12 requests a minute'].join('\n') },
      { label: 'Link limits', value: DEFL },
      { label: 'Will not get', value: WNG },
      { label: 'Note', value: NOTE },
      { label: 'Asked by', value: '"Scout covers the evening questions" (the lead\'s own words)' },
  ];
  assert.deepStrictEqual(cardFor({ link: { ...LINK, kind: 'device' }, before, after, cls: c.cls, reason: 'Scout covers the evening questions', agentLabel: label }),
    CARD({ question: `Share Scout (agent: scout) with ${LQ}?`, details, before: 'Helper (agent: helper) (answer)', after: 'Helper (agent: helper) (answer), Scout (agent: scout) (answer)', stepUp: false }));
});
test('card: cost format and long reason cut', () => {
  const after = norm({ agents: [{ agent: 'helper', limits: { costPerDay: 2.5 } }] });
  const card = cardFor({ link: LINK, before: NONE, after, cls: 'confirm', reason: 'x'.repeat(500), agentLabel: label });
  assert.ok(card.details[1].value.includes('$2.50 a day'));
  assert.strictEqual(card.details[1].label, 'May use: Helper (agent: helper)');
  assert.ok(card.details.at(-1).value.length <= 200 + '"" (the lead\'s own words)'.length);
});
test('describeLink', () => {
  const sh = norm({ agents: [H] });
  assert.strictEqual(describeLink(LINK, sh, label), 'Lake house (another install, active): Helper (agent: helper) (answer questions only; its personality only (no Records, no memory); 6 requests a minute, 1 at a time, 200,000 tokens a day, $1 a day, a queue of 5, 25 MB per file). Its own agents: none.');
  assert.strictEqual(describeLink(LINK, null, label), 'Lake house (another install, active): shares nothing.');
});

// ---- list -------------------------------------------------------------------------------------------------------

test('list: links, not removed ones; no card', async () => {
  fresh(); setup({ agents: [H] });
  shares.saveLink({ ...LINK, id: 'gone-link-01', name: 'Gone', state: 'removed' });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('x');
  const out = await tool.run({ action: 'list' }, ctx);
  assert.ok(out.includes('Lake house (another install, active): Helper'));
  assert.ok(out.includes('lake-house-01'));
  assert.ok(!out.includes('Gone'));
  assert.strictEqual(asked.length, 0);
});

// ---- propose ----------------------------------------------------------------------------------------------------

test('card: fromScreen says the owner asked on the Links screen and never mentions the lead; without it the old row stays', () => {
  const after = norm({ agents: [H] });
  const on = cardFor({ link: LINK, before: NONE, after, cls: 'confirm', reason: 'Changed on the Links screen', agentLabel: label, fromScreen: true });
  assert.deepStrictEqual(on.details.at(-1), { label: 'Asked by', value: 'you, on the Links screen' });
  assert.ok(!JSON.stringify(on).includes('lead'));
  const off = cardFor({ link: LINK, before: NONE, after, cls: 'confirm', reason: 'Because.', agentLabel: label });
  assert.deepStrictEqual(off.details.at(-1), { label: 'Asked by', value: '"Because." (the lead\'s own words)' });
});
test('propose: ctx.fromScreen puts the Links screen wording on the card; a plain ctx keeps the lead\'s words', async () => {
  fresh(); setup({});
  const { tool } = makeTool();
  const a = ctxWith('Cancel', { fromScreen: true });
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', reason: 'Changed on the Links screen' }, a.ctx);
  assert.strictEqual(a.asked.length, 1);
  const rowA = a.asked[0].change.details.find((d) => d.label === 'Asked by');
  assert.strictEqual(rowA.value, 'you, on the Links screen');
  assert.ok(!JSON.stringify(a.asked[0]).includes('the lead'));
  const b = ctxWith('Cancel');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', reason: 'The owner asked for it.' }, b.ctx);
  assert.strictEqual(b.asked[0].change.details.find((d) => d.label === 'Asked by').value, '"The owner asked for it." (the lead\'s own words)');
});

test('propose: card shape, yes applies, log and notify', async () => {
  fresh(); setup({});
  const { tool, notes } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', reason: 'The owner asked for it.' }, ctx);
  assert.strictEqual(asked.length, 1);
  const a = asked[0];
  assert.strictEqual(a.forUser, 'owner-1'); assert.strictEqual(a.adminOnly, true); assert.strictEqual(a.fixed, true); assert.strictEqual(a.choicesOnly, undefined);
  assert.strictEqual(a.stepUp, false); assert.strictEqual(a.kind, 'net_share'); assert.strictEqual(a.reasonFrom, 'agent');
  assert.strictEqual(a.allow_skip, false); assert.deepStrictEqual(a.options, ['Confirm', 'Cancel']); assert.strictEqual(a.yesLabel, 'Confirm');
  assert.strictEqual(a.change.yesLabel, 'Share'); assert.strictEqual(a.change.noLabel, 'Leave as is'); assert.strictEqual(a.change.name, 'Sharing with "Lake house" (link lake-house-01)'); assert.ok(a.change.details.length >= 5); assert.ok(a.change.before.length <= 240 && a.change.after.length <= 240);
  assert.strictEqual(a.question, 'Share Helper (agent: helper) with "Lake house" (link lake-house-01)?');
  assert.ok(out.startsWith('Applied: Helper (agent: helper): added (answer questions only'), out);
  assert.ok(out.endsWith('The owner was notified.'));
  assert.deepStrictEqual(storedShare().agents.map((e) => e.agent), ['helper']);
  assert.deepStrictEqual(notes.map((n) => n.t), ['Helper (agent: helper) now shared with "Lake house" (answer questions only)']);
  const [l] = logLines();
  assert.strictEqual(l.action, 'propose'); assert.strictEqual(l.by, 'lead'); assert.strictEqual(l.person, 'owner-1'); assert.strictEqual(l.at, now);
  assert.strictEqual(l.link, LINK.id); assert.strictEqual(l.before.agents.length, 0); assert.strictEqual(l.after.agents[0].agent, 'helper');
  assert.strictEqual(l.undoUntil, now + 24 * 3600 * 1000);   // a new share is undoable now (feedback: Undo on the result) assert.match(l.id, /^[0-9a-f]{12}$/); assert.strictEqual(notes[0].id, l.id);
});
test('propose: decline, no answer, and stillOffered false change nothing', async () => {
  fresh(); setup({});
  const { tool } = makeTool();
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('Leave as is').ctx), 'The owner did not confirm, so nothing changed.');
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('NO_ANSWER').ctx), 'Nobody answered, so nothing changed.');
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('Confirm', { stillOffered: () => false }).ctx), 'Nothing changed: this turn can no longer change shares.');
  assert.deepStrictEqual(storedShare().agents, []);
  assert.deepStrictEqual(logLines(), []);
});
test('propose: stale guard', async () => {
  fresh(); setup({});
  const { tool } = makeTool();
  const { ctx } = ctxWith(() => { shares.setShare(LINK.id, { agents: [{ agent: 'clerk' }] }); return 'Confirm'; });
  const out = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctx);
  assert.strictEqual(out, 'The share changed while the card was open, so nothing was applied. Propose it again.');
  assert.deepStrictEqual(storedShare().agents.map((e) => e.agent), ['clerk']);
  assert.deepStrictEqual(logLines(), []);
});
test('propose: work needs Docker on this computer; with Docker it asks a step-up card', async () => {
  fresh(); setup({ agents: [] });
  const { ctx, asked } = ctxWith('Confirm');
  const none = makeTool({ linkBox: { available: async () => false } }).tool;
  assert.match(await none.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work' }, ctx), /Work needs Docker on this computer\./);
  assert.strictEqual(asked.length, 0, 'no card without Docker');
  const throws = makeTool({ linkBox: { available: async () => { throw new Error('x'); } } }).tool;
  assert.match(await throws.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work' }, ctx), /Work needs Docker on this computer\./);
  const ok = makeTool({ linkBox: { available: async () => true } }).tool;
  await ok.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work' }, ctx);
  assert.strictEqual(asked.length, 1, 'a card is asked');
  // the card rows use the level wording shared with lib/ui-net-links.js (LEVEL_WORDS.work, left as is); the step-up words are classify's reason
  assert.ok(JSON.stringify(asked[0]).includes('do work for the other side'), 'card names the work level');
});
test('propose: refusals without a card', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  assert.match(await tool.run({ action: 'propose', link: LINK.id, agent: 'nobody' }, ctx), /nobody cannot be shared/);
  // work is offered now: refused only with full knowledge (here) or without Docker (next test)
  assert.match(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work', knowledge: 'full' }, ctx), /Work with full knowledge is not offered yet\./);
  assert.match(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'bogus' }, ctx), /Bad level/);
  assert.match(await tool.run({ action: 'propose', link: LINK.id, ownAgentsMax: 99 }, ctx), /ownAgentsMax/);
  assert.match(await tool.run({ action: 'propose', link: LINK.id, level: 'look' }, ctx), /Say which agent/);
  assert.match(await tool.run({ action: 'propose', link: 'nope' }, ctx), /No such link/);
  // a share limit the card does not show (the run time) cannot ride along unseen, in propose or beside a narrowing
  assert.match(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', limits: { runTtlMs: 7200000 } }, ctx), /limits can set only .*\(not runTtlMs\)/);
  assert.match(await tool.run({ action: 'narrow', link: LINK.id, linkLimits: { rpm: 1, runTtlMs: 7200000 } }, ctx), /linkLimits can set only .*\(not runTtlMs\)/);
  // the call names `agent` (a change field) and it equals the current share, so the answer stays exactly 'Nothing to change.'
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctx), 'Nothing to change.');
  assert.strictEqual(asked.length, 0);
  assert.deepStrictEqual(storedShare().agents.map((e) => [e.agent, e.level]), [['helper', 'answer']]);
});
test('propose: a call that names no change field explains that it named no change and how to share', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, reason: 'x' }, ctx);
  assert.ok(out.startsWith('Nothing to change: this call named no change'), out);
  assert.ok(out.includes('models: { add'), out);
  assert.strictEqual(asked.length, 0);
});
test('propose: the same change field with the current value keeps the bare "Nothing to change."', async () => {
  fresh(); setup({ agents: [H], models: [M] });
  const { tool } = makeTool();
  // `models` is a change field and the model is already shared, so the answer stays exactly 'Nothing to change.'
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, models: { add: [M] } }, ctxWith('x').ctx), 'Nothing to change.');
  assert.strictEqual(await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('x').ctx), 'Nothing to change.');
});
test('propose: a narrowing goes through the narrow path (no card)', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'answer' }, ctx);
  assert.strictEqual(asked.length, 0);
  assert.match(out, /^Applied at once: /);
  assert.strictEqual(storedShare().agents[0].level, 'answer');
});
test('propose: a second agent at defaults is a plain card (no step-up)', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'scout', limits: { rpm: 12 } }, ctx);
  assert.strictEqual(asked[0].stepUp, false);
  assert.strictEqual(storedShare().agents.find((e) => e.agent === 'scout').limits.rpm, 12);
});

// ---- narrow and undo --------------------------------------------------------------------------------------------

test('narrow: applied at once, undo restores', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look', connectors: ['calendar'] }, { agent: 'scout' }] });
  const { tool, notes } = makeTool(); const { ctx, asked } = ctxWith('x');
  const out = await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer', connectors: [] }, ctx);
  assert.strictEqual(asked.length, 0);
  assert.match(out, /^Applied at once: .*The owner can undo it for 24 hours\.$/);
  const s = storedShare().agents.find((e) => e.agent === 'helper');
  assert.strictEqual(s.level, 'answer'); assert.deepStrictEqual(s.connectors, []);
  assert.ok(notes[0].t.includes('Undo it on the Links screen.'));
  const [l] = logLines(); assert.strictEqual(l.undoUntil, now + 24 * 3600 * 1000);
  const u = await tool.undo(l.id, { person: 'owner-1' });   // giving back look and a connector needs no account check now
  assert.strictEqual(u.ok, true, u.text);
  const back = storedShare().agents.find((e) => e.agent === 'helper');
  assert.strictEqual(back.level, 'look'); assert.deepStrictEqual(back.connectors, ['calendar']);
  assert.strictEqual(logLines().at(-1).action, 'undo');
  assert.strictEqual((await tool.undo(l.id, { person: 'owner-1', steppedUp: true })).ok, false);
});
test('narrow: dropAgent takes the agent out', async () => {
  fresh(); setup({ agents: [H, { agent: 'scout' }] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  assert.deepStrictEqual(storedShare().agents.map((e) => e.agent), ['helper']);
  assert.match(await tool.run({ action: 'narrow', link: LINK.id, agent: 'clerk', dropAgent: true }, ctxWith('x').ctx), /not shared/);
});
test('narrow that widens is refused', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool();
  assert.strictEqual(await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'look' }, ctxWith('x').ctx), 'That is not only narrower. Use propose.');
  assert.strictEqual(await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', model: 'anthropic/claude-x' }, ctxWith('x').ctx), 'That is not only narrower. Use propose.');
  assert.strictEqual(storedShare().agents[0].level, 'answer');
});
test('undo refused after a later change and after 24 hours', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('x').ctx);
  const id = logLines()[0].id;
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }, { agent: 'scout' }] });
  assert.deepStrictEqual(await tool.undo(id, { person: 'p' }), { ok: false, text: 'It changed since, so it was not undone.' });
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }] });
  now += 24 * 3600 * 1000 + 1;
  assert.strictEqual((await tool.undo(id, { person: 'p' })).ok, false);
  assert.strictEqual(storedShare().agents[0].level, 'answer');
  assert.strictEqual((await tool.undo('ffffffffffff', {})).ok, false);
});
test('undo does not bring back an agent that has become unshareable since', async () => {
  fresh(); setup({ agents: [H, { agent: 'scout' }] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  const id = logLines()[0].id;
  shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'clerk' }]);   // scout is gone
  try {
    const u = await tool.undo(id, { person: 'p' });
    assert.strictEqual(u.ok, false); assert.match(u.text, /^It cannot be undone: scout cannot be shared/);
    assert.deepStrictEqual(storedShare().agents.map((e) => e.agent), ['helper']);
  } finally { shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }, { name: 'clerk' }]); }
});

// ---- pause, resume, remove --------------------------------------------------------------------------------------

test('pause at once, undo resumes; pause of a non-active link refused', async () => {
  fresh(); setup({ agents: [H] });
  const { tool, notes } = makeTool();
  const out = await tool.run({ action: 'pause', link: LINK.id }, ctxWith('x').ctx);
  assert.match(out, /^Paused "Lake house"/);
  assert.strictEqual(shares.getLink(LINK.id).state, 'paused');
  assert.strictEqual(shares.sharesOf(LINK.id), null);
  assert.ok(notes.length === 1);
  assert.strictEqual(await tool.run({ action: 'pause', link: LINK.id }, ctxWith('x').ctx), 'Only an active link can be paused.');
  const u = await tool.undo(logLines()[0].id, { person: 'p' });
  assert.strictEqual(u.ok, true);
  assert.strictEqual(shares.getLink(LINK.id).state, 'active');
});
test('resume: card, yes resumes; only from paused', async () => {
  fresh(); setup({ agents: [H] }, { ...LINK, state: 'paused' });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  assert.strictEqual(await tool.run({ action: 'resume', link: LINK.id }, ctxWith('Leave as is').ctx), 'The owner did not confirm, so nothing changed.');
  assert.strictEqual(shares.getLink(LINK.id).state, 'paused');
  const out = await tool.run({ action: 'resume', link: LINK.id }, ctx);
  assert.strictEqual(asked[0].question, 'Resume "Lake house" (link lake-house-01)?'); assert.strictEqual(asked[0].yesLabel, 'Confirm'); assert.strictEqual(asked[0].change.yesLabel, 'Resume'); assert.strictEqual(asked[0].stepUp, false);
  assert.deepStrictEqual(asked[0].change.details.map((d) => d.label), ['Link', 'Shares', 'Will not get', 'Note']);
  assert.match(out, /^Resumed/);
  assert.strictEqual(shares.getLink(LINK.id).state, 'active');
  assert.strictEqual(await tool.run({ action: 'resume', link: LINK.id }, ctx), 'Only a paused link can be resumed.');
  // state changed while the card was open
  shares.saveLink({ ...LINK, state: 'paused' });
  const { ctx: c2 } = ctxWith(() => { shares.saveLink({ ...LINK, state: 'flagged' }); return 'Confirm'; });
  assert.strictEqual(await tool.run({ action: 'resume', link: LINK.id }, c2), 'Nothing changed: the link is no longer paused.');
});
test('remove: card, decline, yes removes (real removeLink)', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  assert.strictEqual(await tool.run({ action: 'remove', link: LINK.id }, ctxWith('Leave as is').ctx), 'The owner did not confirm, so nothing changed.');
  assert.strictEqual(shares.getLink(LINK.id).state, 'active');
  assert.strictEqual(await tool.run({ action: 'remove', link: LINK.id, reason: 'The trip is over.' }, ctxWith('Confirm', { stillOffered: () => false }).ctx), 'Nothing changed: this turn can no longer change shares.');
  const out = await tool.run({ action: 'remove', link: LINK.id, reason: 'The trip is over.' }, ctx);
  assert.strictEqual(asked[0].question, 'Remove the link "Lake house" (link lake-house-01)?'); assert.strictEqual(asked[0].yesLabel, 'Confirm'); assert.strictEqual(asked[0].change.yesLabel, 'Remove link');
  assert.deepStrictEqual(asked[0].change.details.map((d) => d.label), ['Link', 'Shared now', 'Ends', 'Asked by']);
  assert.strictEqual(asked[0].change.details[1].value, 'Helper (agent: helper) (answer)');
  assert.strictEqual(asked[0].change.details[2].value, 'Everything shared over this link stops at once: the agents and models you share with them, the agents and models they share with you, and asks in both directions. Agents this link made here are archived and its account is removed. You can pair again later.');
  assert.strictEqual(asked[0].change.details[3].value, '"The trip is over."');
  assert.ok(!JSON.stringify(asked[0].change.details).includes('lead\'s own words'), 'no "the lead\'s own words" on the remove card');
  assert.strictEqual(out, 'Removed: Lake house.');
  assert.strictEqual(shares.getLink(LINK.id).state, 'removed');
  assert.strictEqual(logLines().at(-1).action, 'remove');
});
test('remove: failed clean-up steps are mentioned (stub removeLink)', async () => {
  fresh(); setup({ agents: [H] });
  const stub = { ...shares, removeLink: async () => ({ removed: true, failed: ['x'] }) };
  const { tool } = makeTool({ shares: stub });
  assert.strictEqual(await tool.run({ action: 'remove', link: LINK.id }, ctxWith('Confirm').ctx), 'Removed: Lake house. Some clean-up steps will run again at the next start.');
});
test('remove: card rows are Link, Shared now, Ends, Asked by; empty share and the Links screen have their own words', async () => {
  fresh(); setup({});
  const { tool } = makeTool();
  const { ctx: c0, asked: a0 } = ctxWith('Leave as is');
  await tool.run({ action: 'remove', link: LINK.id }, { ...c0, fromScreen: true });
  assert.deepStrictEqual(a0[0].change.details.map((d) => d.label), ['Link', 'Shared now', 'Ends', 'Asked by']);
  assert.strictEqual(a0[0].change.details[1].value, 'Nothing is shared.');
  assert.strictEqual(a0[0].change.details[2].value, 'Everything shared over this link stops at once: the agents and models you share with them, the agents and models they share with you, and asks in both directions. Agents this link made here are archived and its account is removed. You can pair again later.');
  assert.strictEqual(a0[0].change.details[3].value, 'you, on the Links screen');
  const json = JSON.stringify(a0[0].change.details);
  assert.ok(!json.includes('Will not get') && !json.includes('Note') && !json.includes('lead\'s own words'), 'no old-design rows on the remove card');
  // without the screen and without a reason, the reason row is the plain sentence
  const { ctx: c1, asked: a1 } = ctxWith('Leave as is');
  await tool.run({ action: 'remove', link: LINK.id }, c1);
  assert.deepStrictEqual(a1[0].change.details.map((d) => d.label), ['Link', 'Shared now', 'Ends', 'Asked by']);
  assert.strictEqual(a1[0].change.details[3].value, 'no reason given');
  assert.strictEqual(shares.getLink(LINK.id).state, 'active');
});

// ---- log --------------------------------------------------------------------------------------------------------

test('log: a failed write does not undo the change but is said', async () => {
  fresh(); setup({});
  fs.mkdirSync(path.join(dir, 'share-changes.jsonl'));   // a folder where the file should be
  const { tool } = makeTool();
  const out = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('Confirm').ctx);
  assert.ok(out.includes('(the change log could not be written)'), out);
  assert.strictEqual(storedShare().agents.length, 1);
});
test('log: setLogDirForTests moves the log; notify errors are swallowed; unknown action', async () => {
  fresh(); setup({});
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'net-share-log-'));
  st.setLogDirForTests(other);
  const tool = createShareTool({ now: () => now, notify: () => { throw new Error('boom'); }, agentLabel: label });
  const out = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, ctxWith('Confirm').ctx);
  assert.match(out, /^Applied: /);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(other, 'share-changes.jsonl'), 'utf8').trim()).action, 'propose');
  assert.match(await tool.run({ action: 'dance' }, ctxWith('x').ctx), /Unknown action/);
  st.setLogDirForTests(null);
});
test('TOOL: name, required action, enum', () => {
  assert.strictEqual(st.TOOL.name, 'net_share');
  assert.deepStrictEqual(st.TOOL.parameters.required, ['action']);
  assert.deepStrictEqual(st.TOOL.parameters.properties.action.enum, ['list', 'propose', 'narrow', 'pause', 'resume', 'remove']);
  assert.strictEqual(shares.netDir(), dir);
});

// ---- review r1 -------------------------------------------------------------------------------------------------

const NINE = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'];
async function nineAgents(fn) {
  shares.setAgentsLoaderForTests(() => NINE.map((name) => ({ name })));
  try { return await fn(); } finally { shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }, { name: 'clerk' }]); }
}
test('card rows: a link-limit change is one row and touches no agent row; own agents row present; nothing is cut', async () => {
  await nineAgents(async () => {
    fresh(); setup({ agents: NINE.slice(0, 8).map((agent) => ({ agent })) });
    const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
    const out = await tool.run({ action: 'propose', link: LINK.id, linkLimits: { rpm: 12 }, ownAgentGrants: { web: true } }, ctx);
    assert.match(out, /^Applied: /, out);
    const labels = asked[0].change.details.map((d) => d.label);
    assert.deepStrictEqual(labels, ['Link', 'Link limits', 'Its own agents', 'Will not get', 'Note', 'Asked by']);
    assert.strictEqual(asked[0].change.details.find((d) => d.label === 'Link limits').value.split(' -> ').length, 2);
  });
});
test('card rows: more than ten rows is refused with no card; every fixed row stays', () => {
  const eight = norm({ agents: NINE.slice(0, 8).map((agent) => ({ agent })), ownAgentsMax: 1 });
  assert.strictEqual(st.cardRowCount(NONE, eight), 4 + 8 + 1 + 1);   // + the unchanged Link limits row
  assert.strictEqual(st.cardRowCount(NONE, norm({ agents: [H, { agent: 'scout' }], limits: { rpm: 12 }, ownAgentsMax: 1 })), 4 + 2 + 2);
  const c = cardFor({ link: LINK, before: NONE, after: norm({ agents: [H, { agent: 'scout' }, { agent: 'clerk' }], limits: { rpm: 12 }, ownAgentGrants: { web: true } }), cls: 'stepup', reason: 'r', agentLabel: label });
  assert.deepStrictEqual(c.details.map((d) => d.label).slice(-3), ['Will not get', 'Note', 'Asked by']);
  assert.ok(c.details.some((d) => d.label === 'Its own agents'));
  // an entry's Limits line is its own limits only
  assert.ok(c.details[1].value.includes("Limits: the link's limits"));
});
test('describeLink names every part of the share; resume checks the share it showed', async () => {
  const full = norm({ agents: [H], models: ['local/m-1'], workers: { allowed: true, maxAtOnce: 2, models: ['local/m-1'] }, files: { send: true, receive: true }, events: ['e1'], actions: ['act1'], ownAgentsMax: 2 });
  const text = describeLink(LINK, full, label);
  for (const w of ['models: local/m-1', 'workers: allowed (up to 2 at once', 'files: send and receive', 'events: e1', 'actions: act1', 'Its own agents: up to 2']) assert.ok(text.includes(w), w);
  assert.strictEqual(describeLink(LINK, norm({ models: ['local/m-1'] }), label).includes('shares nothing'), false);
  assert.strictEqual(describeLink(LINK, norm({ files: { send: true } }), label).includes('shares nothing'), false);
  assert.strictEqual(describeLink(LINK, norm({}), label), 'Lake house (another install, active): shares nothing.');
  fresh(); setup({ agents: [H] }, { ...LINK, state: 'paused' });
  const { tool } = makeTool();
  const { ctx } = ctxWith(() => { shares.setShare(LINK.id, { agents: [H, { agent: 'scout' }] }); return 'Confirm'; });
  assert.strictEqual(await tool.run({ action: 'resume', link: LINK.id }, ctx), 'The share changed while the card was open, so the link was not resumed.');
  assert.strictEqual(shares.getLink(LINK.id).state, 'paused');
});
test('undo is bound to the exact state: pause, resume, pause again -> the first pause cannot be undone', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool();
  await tool.run({ action: 'pause', link: LINK.id }, ctxWith('x').ctx);
  await tool.run({ action: 'resume', link: LINK.id }, ctxWith('Confirm').ctx);
  await tool.run({ action: 'pause', link: LINK.id }, ctxWith('x').ctx);
  const [first, , second] = logLines();
  assert.deepStrictEqual(await tool.undo(first.id, { person: 'p' }), { ok: false, text: 'It changed since, so it was not undone.' });
  assert.strictEqual(shares.getLink(LINK.id).state, 'paused');
  assert.strictEqual((await tool.undo(second.id, { person: 'p' })).ok, true);
  assert.strictEqual(shares.getLink(LINK.id).state, 'active');
  // every log entry has linkState and shareAfter
  for (const l of logLines()) { assert.ok(['active', 'paused', 'removed'].includes(l.linkState), l.action); assert.ok(Array.isArray(l.shareAfter.agents)); }
  assert.strictEqual(logLines()[0].linkState, 'paused');
});
test('undo after a later entry of any kind for the same link is refused; another link does not matter', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }, { agent: 'scout' }] });
  shares.saveLink({ ...LINK, id: 'other-link-01', name: 'Other' }); shares.setShare('other-link-01', { agents: [H] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  await tool.run({ action: 'pause', link: 'other-link-01' }, ctxWith('x').ctx);
  const [a] = logLines();
  assert.strictEqual((await tool.undo(a.id, { person: 'p' })).ok, true);
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }, { agent: 'scout' }] });
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('x').ctx);
  assert.deepStrictEqual(await tool.undo(logLines()[0].id, { person: 'p' }), { ok: false, text: 'It changed since, so it was not undone.' });
});
test('undo that widens a lot needs the step-up; a pause undo and a small widening do not', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('x').ctx);
  const id = logLines()[0].id;
  assert.strictEqual((await tool.undo(id, { person: 'p' })).ok, true);
  assert.strictEqual(storedShare().agents[0].level, 'look');
  // giving back work on a link that never passed the work check still needs it; after the check has passed once, it does not
  fresh(); setup({ agents: [{ agent: 'helper', level: 'work' }] });
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('x').ctx);
  const wid = logLines()[0].id;
  const w = await tool.undo(wid, { person: 'p', steppedUp: false });
  assert.strictEqual(w.ok, false); assert.strictEqual(w.needsStepUp, true);
  assert.strictEqual(storedShare().agents[0].level, 'answer');
  assert.strictEqual((await tool.undo(wid, { person: 'p', steppedUp: true })).ok, true);
  assert.strictEqual(storedShare().agents[0].level, 'work');
  fresh(); setup({ agents: [H, { agent: 'scout' }] });
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  assert.strictEqual((await tool.undo(logLines()[0].id, { person: 'p' })).ok, true, 'a plain agent coming back is a confirm-class widening');
  fresh(); setup({ agents: [H] });
  await tool.run({ action: 'pause', link: LINK.id }, ctxWith('x').ctx);
  assert.strictEqual((await tool.undo(logLines()[0].id, { person: 'p' })).ok, true);
});
test('link names: a name that matches two links changes nothing; the id always works; the card names the id', async () => {
  fresh(); setup({ agents: [H] });
  shares.saveLink({ ...LINK, id: 'lake-house-02', name: 'LAKE HOUSE' }); shares.setShare('lake-house-02', { agents: [H] });
  shares.saveLink({ ...LINK, id: 'lake-gone-001', name: 'Lake house', state: 'removed' });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  const want = 'More than one link is called "lake house": use its id (lake-house-01, lake-house-02).';
  for (const action of ['propose', 'narrow', 'pause', 'resume', 'remove']) assert.strictEqual(await tool.run({ action, link: 'lake house', agent: 'helper', level: 'look' }, ctx), want, action);
  assert.strictEqual(asked.length, 0);
  assert.strictEqual(shares.getLink(LINK.id).state, 'active'); assert.strictEqual(shares.getLink('lake-house-02').state, 'active');
  assert.match(await tool.run({ action: 'pause', link: 'lake-house-02' }, ctx), /^Paused/);
  assert.strictEqual(shares.getLink('lake-house-02').state, 'paused'); assert.strictEqual(shares.getLink(LINK.id).state, 'active');
});
test('agent names: display shown with the name only when they differ; knowledgeSet items and connectors are quoted', async () => {
  const same = (n) => n;
  const c = cardFor({ link: LINK, before: NONE, after: norm({ agents: [{ agent: 'helper', knowledge: 'set', knowledgeSet: ['a', 'b'], connectors: ['calendar', 'mail'] }] }), cls: 'stepup', reason: '', agentLabel: same });
  assert.strictEqual(c.question, 'Share helper with "Lake house" (link lake-house-01)?');
  assert.strictEqual(c.details[1].label, 'May use: helper');
  assert.ok(c.details[1].value.includes('its personality and: "a", "b"'));
  assert.ok(c.details[1].value.includes('Connectors: "calendar", "mail"'));
  assert.ok(describeLink(LINK, norm({ agents: [H] }), label).includes('Helper (agent: helper) ('));
});

// ---- review r2: whole rows, whole summary, undo bound to the revision ----------------------------------------------

test('r2: a card that would be cut is refused with no card and nothing changes; a normal card fits', async () => {
  fresh(); setup({});
  const items = Array.from({ length: 20 }, (_, i) => `item-${String(i).padStart(2, '0')}-${'x'.repeat(72)}`);
  const big = { action: 'propose', link: LINK.id, agent: 'helper', level: 'look', knowledge: 'set', knowledgeSet: items, connectors: items.map((s) => `c${s}`.slice(0, 80)), limits: { tokensPerDay: 900000000, costPerDay: 9999 }, reason: 'x' };
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  assert.strictEqual(await tool.run(big, ctx), 'Too much for one card. Propose it in smaller steps.');
  assert.strictEqual(asked.length, 0); assert.deepStrictEqual(storedShare().agents, []); assert.deepStrictEqual(logLines(), []);
  const ok = await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'look', reason: 'r' }, ctx);
  assert.match(ok, /^Applied/); assert.strictEqual(asked.length, 1);
  assert.ok(st.cardFits(asked[0].change.details));
  assert.strictEqual(st.cardFits([{ label: 'x'.repeat(41), value: 'a' }]), false);
  assert.strictEqual(st.cardFits([{ label: 'a', value: 'x'.repeat(2001) }]), false);
  assert.strictEqual(st.cardFits(Array.from({ length: 11 }, () => ({ label: 'a', value: 'b' }))), false);
  assert.strictEqual(st.cardFits([{ label: 'a', value: 'x'.repeat(2000) }]), true);
});

test('r2: resume with a long share splits the Shares row, or refuses when even that does not fit', async () => {
  fresh();
  const items = Array.from({ length: 20 }, (_, i) => `item-${String(i).padStart(2, '0')}-${'x'.repeat(72)}`);
  setup({ agents: [{ agent: 'helper', level: 'look', knowledge: 'set', knowledgeSet: items.slice(0, 7) }, { agent: 'scout', level: 'look', knowledge: 'set', knowledgeSet: items.slice(0, 7) }], models: Array.from({ length: 30 }, (_, i) => `local/model-${i}`), files: { send: true } }, { ...LINK, state: 'paused' });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'resume', link: LINK.id }, ctx);
  assert.match(out, /^Resumed/);
  const labels = asked[0].change.details.map((d) => d.label);
  assert.ok(labels.includes('Shares: agents') && labels.includes('Shares: models and workers'), labels.join('|'));
  assert.ok(st.cardFits(asked[0].change.details));
  fresh();
  setup({ agents: [{ agent: 'helper', level: 'look', knowledge: 'set', knowledgeSet: items }, { agent: 'scout', level: 'look', knowledge: 'set', knowledgeSet: items }] }, { ...LINK, state: 'paused' });
  const b = ctxWith('Confirm');
  assert.strictEqual(await tool.run({ action: 'resume', link: LINK.id }, b.ctx), 'Too much for one card. Propose it in smaller steps.');
  assert.strictEqual(b.asked.length, 0); assert.strictEqual(shares.getLink(LINK.id).state, 'paused');
});

test('r2: shareSummary names every part; a models-only link is not "nothing shared"; at most 240 characters with an ellipsis', async () => {
  const sum = (raw) => st.shareSummary(raw, (n) => n);   // names as they are: no "(agent: ...)" suffix
  assert.strictEqual(sum(norm({})), 'nothing shared');
  assert.strictEqual(sum(norm({ agents: [H] })), 'helper (answer)');
  assert.strictEqual(sum(norm({ models: ['local/qwen-a', 'ollama/gemma-b'] })), 'models: local/qwen-a, ollama/gemma-b');
  assert.strictEqual(sum(norm({ agents: [H], workers: { allowed: true, maxAtOnce: 2 }, files: { send: true, receive: true }, events: ['e1'], actions: ['a1'], ownAgentsMax: 3 })),
    'helper (answer); workers allowed; files: send/receive; events: e1; actions: a1; its own agents: up to 3');
  const long = sum(norm({ models: Array.from({ length: 30 }, (_, i) => `local/model-${i}`) }));
  assert.strictEqual(long.length, 240); assert.ok(long.endsWith('…'));
  fresh(); setup({ models: ['local/qwen-a'] }, { ...LINK, state: 'paused' });
  const { tool } = makeTool(); const { ctx, asked } = ctxWith('Confirm');
  await tool.run({ action: 'resume', link: LINK.id }, ctx);
  assert.match(asked[0].change.after, /^active: models: local\/qwen-a$/);
  assert.match(asked[0].change.before, /^paused: models: /);
});

test('r2: undo is bound to the revision in the shared store', async () => {
  fresh(); setup({ agents: [H] });
  let m = makeTool();
  await m.tool.run({ action: 'pause', link: LINK.id }, ctxWith('Confirm').ctx);
  const id = logLines()[0].id; assert.strictEqual(logLines()[0].rev, shares.linkRev(LINK.id));
  shares.saveLink({ ...shares.getLink(LINK.id), state: 'active' }); shares.saveLink({ ...shares.getLink(LINK.id), state: 'paused' });
  assert.deepStrictEqual(await m.tool.undo(id, { person: 'p' }), { ok: false, text: 'It changed since, so it was not undone.' });
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  m = makeTool();
  await m.tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('Confirm').ctx);
  const nid = logLines()[0].id;
  shares.setShare(LINK.id, shares.sharesOf(LINK.id, { anyState: true }));
  assert.strictEqual((await m.tool.undo(nid, { person: 'p', steppedUp: true })).ok, false);
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  m = makeTool();
  await m.tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('Confirm').ctx);
  assert.strictEqual((await m.tool.undo(logLines()[0].id, { person: 'p', steppedUp: true })).ok, true);
});

test('r2: link rev counts every change; a caller-passed rev is ignored; unknown link has none', async () => {
  fresh();
  assert.strictEqual(shares.linkRev('nope-nope'), null);
  shares.saveLink({ ...LINK, rev: 99 });
  assert.strictEqual(shares.linkRev(LINK.id), 1); assert.strictEqual(shares.getLink(LINK.id).rev, 1);
  shares.setShare(LINK.id, { agents: [H] }); assert.strictEqual(shares.linkRev(LINK.id), 2);
  shares.saveLink({ ...shares.getLink(LINK.id), rev: 1 }); assert.strictEqual(shares.linkRev(LINK.id), 3);
  assert.strictEqual(shares.dropShare(LINK.id), true); assert.strictEqual(shares.linkRev(LINK.id), 4);
  assert.strictEqual(shares.listLinks()[0].rev, 4);
  await shares.removeLink(LINK.id); assert.strictEqual(shares.linkRev(LINK.id), 5);
});

// ---- review r3: the revision is written before the share; forgetAgent counts as a change ---------------------------
test('r3: a failed revision write leaves the share as it was (setShare and dropShare)', () => {
  fresh(); setup({ agents: [H] });
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => { if (String(to).endsWith('links.json')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); return realRename(from, to); };
  try {
    assert.throws(() => shares.setShare(LINK.id, { agents: [{ agent: 'helper', level: 'look' }] }), /no space left/);
    assert.strictEqual(storedShare().agents[0].level, 'answer');
    assert.throws(() => shares.dropShare(LINK.id), /no space left/);
    assert.deepStrictEqual(storedShare().agents.map((e) => e.agent), ['helper']);
  } finally { fs.renameSync = realRename; }
});
test('r3: forgetAgent grows the revision of every link it touched, so an older undo there no longer applies', async () => {
  fresh(); setup({ agents: [H, { agent: 'scout' }] });
  const { tool } = makeTool();
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctxWith('x').ctx);
  const id = logLines()[0].id;
  const r0 = shares.linkRev(LINK.id);
  assert.strictEqual(shares.forgetAgent('helper'), true);
  assert.strictEqual(shares.linkRev(LINK.id), r0 + 1);
  assert.strictEqual((await tool.undo(id, { person: 'p' })).ok, false);
});

// ---- shared models ----------------------------------------------------------------------------------------------

const M = 'local/qwen3.8-27b';
test('models: net_share add -> a plain card (no account check) and the row naming the model; applied only after yes', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool();
  const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { add: [M] }, reason: 'Share the box.' }, ctx);
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(asked[0].stepUp, false);
  const row = asked[0].change.details.find((d) => d.label === 'Share a model');
  assert.ok(row && row.value.startsWith(`Share the model ${M}: the other side's prompts will run on this computer`), JSON.stringify(row));
  assert.match(out, /^Applied: /);
  assert.deepStrictEqual(storedShare().models, [M]);
});
test('models: a Claude plan or API model shows on the card that its use counts against this computer\'s plan or spending', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool();
  const lines = [];
  for (const id of ['claude-sdk/claude-opus-5-5', 'anthropic/claude-x', 'local/m-9']) {
    const { ctx, asked } = ctxWith('Cancel');
    await tool.run({ action: 'propose', link: LINK.id, models: { add: [id] } }, ctx);
    lines.push(JSON.stringify(asked));
  }
  assert.match(lines[0], /counts against this computer's Claude plan/);
  assert.match(lines[1], /billed to this computer's API spending/);
  assert.ok(!/Claude plan|API spending/.test(lines[2]));
  assert.match(require('../lib/net/share-tool.js').TOOL.parameters.properties.models.description, /codex-cli\/\) can be shared only from a computer where Docker runs/);
});
const stubBox = (ok) => { const b = { calls: 0, available: async () => { b.calls++; return ok; } }; return b; };
test('models: a ChatGPT subscription model with the sealed box missing is refused with CODEX_BOX_MISSING, before any card; nothing changes', async () => {
  fresh(); setup({ agents: [H] });
  const box = stubBox(false);
  const { tool } = makeTool({ codexBox: box });
  const cx = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { add: ['codex-cli/gpt-6'] } }, cx.ctx);
  assert.strictEqual(out, shares.CODEX_BOX_MISSING);
  assert.strictEqual(cx.asked.length, 0);
  assert.deepStrictEqual(storedShare().models, []);
  assert.strictEqual(box.calls, 1);
});
test('models: with the sealed box available a ChatGPT subscription model gets the normal card and is applied on yes; removing it later needs no box', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool({ codexBox: stubBox(true) });
  const cx = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { add: ['codex-cli/gpt-6'] } }, cx.ctx);
  assert.strictEqual(cx.asked.length, 1);
  assert.match(out, /^Applied: /);
  assert.deepStrictEqual(storedShare().models, ['codex-cli/gpt-6']);
  const gone = stubBox(false);
  const t2 = makeTool({ codexBox: gone }).tool;
  const out2 = await t2.run({ action: 'propose', link: LINK.id, models: { remove: ['codex-cli/gpt-6'] } }, ctxWith('Confirm').ctx);
  assert.match(out2, /^Applied/);
  assert.deepStrictEqual(storedShare().models, []);
  assert.strictEqual(gone.calls, 0);
});
test('models: a cancelled add changes nothing; a linked model is refused before any card', async () => {
  fresh(); setup({ agents: [H] });
  const { tool } = makeTool();
  await tool.run({ action: 'propose', link: LINK.id, models: { add: [M] } }, ctxWith('Cancel').ctx);
  assert.deepStrictEqual(storedShare().models, []);
  const { ctx, asked } = ctxWith('Confirm');
  const out2 = await tool.run({ action: 'propose', link: LINK.id, models: { add: ['linked/lk-abcdef/local/x'] } }, ctx);
  assert.match(out2, /only models this computer runs itself can be shared/);
  assert.strictEqual(asked.length, 0);
});
test('models: remove -> applied at once, no card, undoable (undoing gives it back with no account check)', async () => {
  fresh(); setup({ agents: [H], models: [M, 'ollama/gemma-b'] });
  const { tool } = makeTool();
  const { ctx, asked } = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { remove: [M] } }, ctx);
  assert.strictEqual(asked.length, 0);
  assert.match(out, /^Applied at once: .*Model local\/qwen3\.8-27b: no longer shared.*24 hours/);
  assert.deepStrictEqual(storedShare().models, ['ollama/gemma-b']);
  const [l] = logLines(); assert.ok(l.undoUntil);
  assert.strictEqual((await tool.undo(l.id, { person: 'owner-1' })).ok, true);
  assert.deepStrictEqual(storedShare().models, [M, 'ollama/gemma-b']);
});
test('models: removing a model that is not shared is refused; narrow mode may only remove', async () => {
  fresh(); setup({ agents: [H], models: [M] });
  const { tool } = makeTool();
  assert.match(await tool.run({ action: 'narrow', link: LINK.id, models: { remove: ['local/other'] } }, ctxWith('x').ctx), /not shared/);
  assert.strictEqual(await tool.run({ action: 'narrow', link: LINK.id, models: { add: ['local/other'] } }, ctxWith('x').ctx), 'That is not only narrower. Use propose.');
  assert.match(await tool.run({ action: 'narrow', link: LINK.id, models: { limits: { 'local/other': { concurrent: 2 } } } }, ctxWith('x').ctx), /only for a model that is shared/);
});
test('models: raising a limit needs the card alone; lowering applies at once', async () => {
  fresh(); setup({ agents: [H], models: [M], modelLimits: { [M]: { concurrent: 2 } } });
  const { tool } = makeTool();
  const up = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { concurrent: 4 } } } }, up.ctx);
  assert.strictEqual(up.asked.length, 1); assert.strictEqual(up.asked[0].stepUp, false);
  assert.ok(up.asked[0].change.details.some((d) => d.label === 'Model limits' && /2 at a time, 2,000,000 tokens a day, 30 calls a minute, a queue of 3 -> 4 at a time, 2,000,000 tokens a day, 30 calls a minute, a queue of 3/.test(d.value)));
  assert.match(out, /^Applied: /);
  assert.strictEqual(storedShare().modelLimits[M].concurrent, 4);
  const down = ctxWith('Confirm');
  const out2 = await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { tokensPerDay: 5000 } } } }, down.ctx);
  assert.strictEqual(down.asked.length, 0);
  assert.match(out2, /^Applied at once: /);
  assert.strictEqual(storedShare().modelLimits[M].tokensPerDay, 5000);
});
test('models: raising rpm or queueMax is a plain card; lowering either applies at once', async () => {
  fresh(); setup({ agents: [H], models: [M], modelLimits: { [M]: { rpm: 60, queueMax: 5 } } });
  const { tool } = makeTool();
  const up = ctxWith('Confirm');
  const out = await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { rpm: 120 } } } }, up.ctx);
  assert.strictEqual(up.asked.length, 1); assert.strictEqual(up.asked[0].stepUp, false);
  assert.ok(up.asked[0].change.details.some((d) => d.label === 'Model limits' && /60 calls a minute/.test(d.value) && /120 calls a minute/.test(d.value)));
  assert.match(out, /^Applied: /);
  assert.strictEqual(storedShare().modelLimits[M].rpm, 120);
  const up2 = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { queueMax: 8 } } } }, up2.ctx);
  assert.strictEqual(up2.asked.length, 1); assert.strictEqual(up2.asked[0].stepUp, false);
  assert.strictEqual(storedShare().modelLimits[M].queueMax, 8);
  const down = ctxWith('Confirm');
  const out2 = await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { rpm: 10, queueMax: 1 } } } }, down.ctx);
  assert.strictEqual(down.asked.length, 0);
  assert.match(out2, /^Applied at once: /);
  assert.strictEqual(storedShare().modelLimits[M].rpm, 10);
  assert.strictEqual(storedShare().modelLimits[M].queueMax, 1);
  const bad = await tool.run({ action: 'propose', link: LINK.id, models: { limits: { [M]: { rpm: 601 } } } }, ctxWith('Confirm').ctx);
  assert.match(bad, /rpm must be a whole number from 1 to 600/);
});
test('models: classify an rpm or queueMax change as stepup (up) and narrow (down); the default is not a change', () => {
  const m = (modelLimits) => norm({ models: [M], modelLimits });
  assert.strictEqual(classify(m({ [M]: { rpm: 10 } }), m({ [M]: { rpm: 11 } })).cls, 'stepup');
  assert.strictEqual(classify(m({ [M]: { queueMax: 3 } }), m({ [M]: { queueMax: 4 } })).cls, 'stepup');
  assert.strictEqual(classify(m({ [M]: { rpm: 10 } }), m({ [M]: { rpm: 9 } })).cls, 'narrow');
  assert.strictEqual(classify(m({}), m({ [M]: { rpm: 30, queueMax: 3 } })).cls, 'same');
});
test('models: classify; adding is a stepup, removing a narrow, no blanket "models changed"; a limit at its default is not a change', () => {
  const m = (models, modelLimits) => norm({ models, modelLimits });
  assert.strictEqual(classify(m([]), m([M])).cls, 'stepup');
  assert.strictEqual(classify(m([M]), m([])).cls, 'narrow');
  assert.strictEqual(classify(m([M]), m([M], { [M]: { concurrent: 1, tokensPerDay: 2000000 } })).cls, 'same');
  assert.strictEqual(classify(m([M]), m([M], { [M]: { concurrent: 3 } })).cls, 'stepup');
  assert.strictEqual(classify(m([M], { [M]: { concurrent: 3 } }), m([M])).cls, 'narrow');
  assert.ok(!classify(m([]), m([M])).why.includes('models changed'));
});
test('models: many changes become one "N models" row and the card still fits', () => {
  const ids = Array.from({ length: 6 }, (_, i) => `local/m-${i}`);
  const c = cardFor({ link: LINK, before: norm({ agents: [H] }), after: norm({ agents: [H], models: ids }), cls: 'stepup', reason: 'x', agentLabel: label });
  assert.ok(c.details.some((d) => d.label === '6 models' && ids.every((id) => d.value.includes(id))));
  assert.ok(st.cardFits(c.details));
  assert.strictEqual(c.stepUp, false);
});
test('card: a models-only change shows the model wording, not the agent wording', () => {
  const WNG_MODEL = 'The other side can only send requests to the shared models and get their answers. It cannot reach your agents, files, settings or tools, or run anything on this computer.';
  const NOTE_MODEL = 'A shared model sees only what the other side sends it, never your agents, Records or files.';
  const c = cardFor({ link: LINK, before: norm({}), after: norm({ models: [M] }), cls: 'stepup', reason: 'Share the box.', agentLabel: label });
  const wng = c.details.find((d) => d.label === 'Will not get');
  const note = c.details.find((d) => d.label === 'Note');
  assert.strictEqual(wng.value, WNG_MODEL);
  assert.notStrictEqual(wng.value, WNG);   // the model wording, not the agent wording
  assert.ok(!/agent\b/.test(wng.value));   // the word "agent" itself (the mandated model wording only ever says "agents")
  assert.strictEqual(note.value, NOTE_MODEL);
  assert.deepStrictEqual(c.details.map((d) => d.label).slice(-3), ['Will not get', 'Note', 'Asked by']);
});
test('card: a change that adds an agent keeps the old wording exactly', () => {
  const c = cardFor({ link: LINK, before: norm({}), after: norm({ agents: [H] }), cls: 'stepup', reason: 'Share Helper.', agentLabel: label });
  const wng = c.details.find((d) => d.label === 'Will not get');
  const note = c.details.find((d) => d.label === 'Note');
  assert.strictEqual(wng.value, WNG);
  assert.strictEqual(note.value, NOTE);
  // even a models-only card that also adds an agent keeps the old wording
  const c2 = cardFor({ link: LINK, before: norm({}), after: norm({ agents: [H], models: [M] }), cls: 'stepup', reason: 'x', agentLabel: label });
  assert.strictEqual(c2.details.find((d) => d.label === 'Will not get').value, WNG);
  assert.strictEqual(c2.details.find((d) => d.label === 'Note').value, NOTE);
});

// ---- one Confirm: the account check is only for the first 'work' level on a link ---------------------------------

const DOCKER = { linkBox: { available: async () => true } };
const LINK2 = { id: 'river-cabin-02', name: 'River cabin', kind: 'install', userId: 'kim', role: 'dialer', state: 'active' };
test('one Confirm: raising a link limit far beyond its bound, a first agent and a look level are plain cards', async () => {
  fresh(); setup({});
  const { tool } = makeTool(DOCKER);
  const a = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper' }, a.ctx);
  assert.strictEqual(a.asked[0].stepUp, false, 'first agent');
  const b = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, linkLimits: { rpm: 500 } }, b.ctx);
  assert.strictEqual(b.asked.length, 1); assert.strictEqual(b.asked[0].stepUp, false, 'raised limit');
  assert.strictEqual(storedShare().limits.rpm, 500);
});
test('one Confirm: level work asks the account check the first time on a link; once passed it is a plain card there, and still asked on another link', async () => {
  fresh(); setup({ agents: [H, { agent: 'scout' }] }); shares.saveLink(LINK2); shares.setShare(LINK2.id, { agents: [H] });
  const { tool } = makeTool(DOCKER);
  assert.strictEqual(shares.getLink(LINK.id).workCheckedAt, undefined);
  const w1 = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work' }, w1.ctx);
  assert.strictEqual(w1.asked[0].stepUp, true, 'first work change on the link');
  assert.strictEqual(w1.asked[0].change.meaning.includes('password'), true);
  assert.ok(Number.isFinite(Date.parse(shares.getLink(LINK.id).workCheckedAt)), 'recorded on the link when confirmed');
  assert.strictEqual(storedShare().agents.find((e) => e.agent === 'helper').level, 'work');
  const w2 = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'scout', level: 'work' }, w2.ctx);
  assert.strictEqual(w2.asked[0].stepUp, false, 'second work change on the same link');
  assert.strictEqual(w2.asked[0].change.meaning.includes('password'), false);
  assert.strictEqual(storedShare().agents.find((e) => e.agent === 'scout').level, 'work');
  const w3 = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK2.id, agent: 'helper', level: 'work' }, w3.ctx);
  assert.strictEqual(w3.asked[0].stepUp, true, 'another link asks again');
  // a declined work card records nothing; saving the link again keeps the mark
  fresh(); setup({ agents: [H] });
  await makeTool(DOCKER).tool.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'work' }, ctxWith('Cancel').ctx);
  assert.strictEqual(shares.getLink(LINK.id).workCheckedAt, undefined);
  assert.strictEqual(shares.markWorkChecked(LINK.id), true);
  const kept = shares.getLink(LINK.id).workCheckedAt;
  shares.saveLink({ ...shares.getLink(LINK.id), state: 'paused' });
  assert.strictEqual(shares.getLink(LINK.id).workCheckedAt, kept);
  assert.strictEqual(shares.markWorkChecked('nope-nope-nope'), false);
});
test('one Confirm: a work-restoring undo that passes the check marks the link checked for work', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'work' }] });
  assert.strictEqual(shares.getLink(LINK.id).workCheckedAt, undefined);
  const { tool } = makeTool(DOCKER);
  await tool.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctxWith('x').ctx);
  const id = logLines()[0].id;
  const refused = await tool.undo(id, { person: 'p' });
  assert.strictEqual(refused.ok, false); assert.strictEqual(refused.needsStepUp, true);
  assert.strictEqual(shares.getLink(LINK.id).workCheckedAt, undefined, 'refused undo records nothing');
  assert.strictEqual(storedShare().agents[0].level, 'answer');
  const done = await tool.undo(id, { person: 'p', steppedUp: true });
  assert.strictEqual(done.ok, true, done.text);
  assert.strictEqual(storedShare().agents[0].level, 'work');
  assert.ok(Number.isFinite(Date.parse(shares.getLink(LINK.id).workCheckedAt)), 'recorded on the link when the check was passed for the undo');
  const w2 = ctxWith('Confirm');
  await tool.run({ action: 'propose', link: LINK.id, agent: 'scout', level: 'work' }, w2.ctx);
  assert.strictEqual(w2.asked[0].stepUp, false, 'work turned on again on this link is a plain card');
});
