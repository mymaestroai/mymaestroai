'use strict';
// approval_advice (lib/approval-advice, design 8d): the agent's advice for its next approval card, kept per agent + turn for two
// minutes and used once; the policy gate puts `recommend` on the card (the advice, or the generic default with the rule's plain reason);
// the pages draw it in plain words. Offline; the tests that load lib/ use a throwaway copy of the install (never the real data/).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ROOT = path.join(__dirname, '..');
const ISO = makeIsolatedInstall('approval-advice-');
const L = (p) => require(path.join(ISO.lib, p));
const AA = L('approval-advice');
const tp = L('tool-policy');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });
const { createGate } = L('policy-gate');
const HR = require(path.join(ROOT, 'lib', 'ui-recommend.js'));
const CH = require(path.join(ROOT, 'lib', 'ui-card-header.js'));

const clock = () => { const c = { t: 1_000_000, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const adv = (o = {}) => ({ tool: 'Bash', action: 'copy a report to a shared folder', recommend: 'allow', why: 'It is the report you asked for.', ...o });

test('matching advice is taken once, with the agent\'s choice and why', () => {
  const s = AA.createAdviceStore({ now: clock().now });
  assert.deepStrictEqual(s.record('agent-a', 't1', adv()), { ok: true });
  const got = s.take('agent-a', 't1', 'Bash');
  assert.strictEqual(got.choice, 'allow');
  assert.strictEqual(got.why, 'It is the report you asked for.');
  assert.strictEqual(s.take('agent-a', 't1', 'Bash'), null, 'used once');
  assert.strictEqual(s.size(), 0);
});

test('expired, other agent, other turn and other tool give nothing (the card falls back to the default)', () => {
  const c = clock();
  const s = AA.createAdviceStore({ now: c.now });
  s.record('agent-a', 't1', adv());
  assert.strictEqual(s.take('agent-b', 't1', 'Bash'), null, 'other agent');
  assert.strictEqual(s.take('agent-a', 't2', 'Bash'), null, 'other turn');
  assert.strictEqual(s.take('agent-a', 't1', 'Write'), null, 'other tool');
  assert.strictEqual(s.take('agent-a', 't1', 'bash'), null, 'the tool name must match exactly');
  c.tick(AA.LIFE_MS - 1);
  assert.ok(s.take('agent-a', 't1', 'Bash'), 'still there just inside the two minutes');
  s.record('agent-a', 't1', adv());
  c.tick(AA.LIFE_MS);
  assert.strictEqual(s.take('agent-a', 't1', 'Bash'), null, 'expired after two minutes');
  assert.strictEqual(s.size(), 0, 'expired advice is dropped');
});

test('a mismatch does not use the advice up; the hub\'s own tools answer to both their names', () => {
  const s = AA.createAdviceStore({ now: clock().now });
  s.record('agent-a', 't1', adv({ tool: 'mcp__hub__Bash' }));
  assert.strictEqual(s.take('agent-a', 't1', 'Write'), null);
  assert.ok(s.take('agent-a', 't1', 'Bash'), 'still waiting for its own tool');
});

test('tool identity: advice never crosses tool namespaces; only the hub\'s own tools are aliased (table from lib/hub-tools TOOL_NAMES)', () => {
  const s = AA.createAdviceStore({ now: clock().now });
  s.record('agent-a', 't1', adv({ tool: 'mcp__alpha__lookup' }));
  assert.strictEqual(s.take('agent-a', 't1', 'mcp__beta__lookup'), null, 'another server\'s tool of the same name');
  assert.strictEqual(s.take('agent-a', 't1', 'lookup'), null, 'the bare name is not the same tool');
  assert.ok(s.take('agent-a', 't1', 'mcp__alpha__lookup'), 'the exact full name');
  // hub tools: both directions
  s.record('agent-a', 't1', adv({ tool: 'mcp__hub__Write' }));
  assert.ok(s.take('agent-a', 't1', 'Write'), 'mcp__hub__Write advice attaches to Write');
  s.record('agent-a', 't1', adv({ tool: 'Write' }));
  assert.ok(s.take('agent-a', 't1', 'mcp__hub__Write'), 'Write advice attaches to mcp__hub__Write');
  // an unknown server's Write is not the hub's Write
  s.record('agent-a', 't1', adv({ tool: 'mcp__x__Write' }));
  assert.strictEqual(s.take('agent-a', 't1', 'Write'), null);
  assert.strictEqual(s.take('agent-a', 't1', 'mcp__hub__Write'), null);
  const s2 = AA.createAdviceStore({ now: clock().now });
  s2.record('agent-a', 't1', adv({ tool: 'Write' }));
  assert.strictEqual(s2.take('agent-a', 't1', 'mcp__x__Write'), null);
  // the table is the hub's tool list
  for (const n of L('hub-tools').TOOL_NAMES) assert.strictEqual(AA.toolKey(n), `mcp__hub__${n}`, n);
  assert.strictEqual(AA.toolKey('mcp__agent-hub__approval_advice'), 'mcp__agent-hub__approval_advice');
});

test('the turn id is the one captured when the call started: record refuses and take discards once that turn has ended', () => {
  const s = AA.createAdviceStore({ now: clock().now });
  const r = s.record('agent-a', 'turn-A', adv(), { current: 'turn-B' });
  assert.deepStrictEqual(r, { ok: false, error: 'That turn has ended; nothing was noted.' });
  assert.strictEqual(s.size(), 0, 'nothing kept in either turn');
  assert.deepStrictEqual(s.record('agent-a', 'turn-A', adv(), { current: 'turn-A' }), { ok: true });
  assert.strictEqual(s.take('agent-a', 'turn-A', 'Bash', { current: 'turn-B' }), null, 'a delayed gated call from turn A, turn B now running');
  assert.strictEqual(s.size(), 1, 'discarded, not used up');
  assert.ok(s.take('agent-a', 'turn-A', 'Bash', { current: 'turn-A' }));
});

// ── offered ─────────────────────────────────────────────────────────────────────────────────────

test('offered: an own turn of an admin-side agent with cards on; not for member-owned, link turn, cards off, worker, temporary worker, check agent', () => {
  const on = () => true;
  const lead = { name: 'agent-a', category: 'primary', lead: true };
  assert.strictEqual(AA.offered({ agent: lead, approvalsOn: on }), true);
  assert.strictEqual(AA.offered({ agent: { name: 'agent-b', category: 'primary' }, approvalsOn: on }), true, 'a team head');
  assert.strictEqual(AA.offered({ agent: lead, approvalsOn: () => false, approvalClasses: () => new Set(['sudo']) }), true, 'cards on for a listed class');
  assert.strictEqual(AA.offered({ agent: lead, approvalsOn: () => false }), false, 'approvals off');
  assert.strictEqual(AA.offered({ agent: { ...lead, owner: 'member-1' }, approvalsOn: on, isMemberOwned: () => true }), false, 'member-owned');
  assert.strictEqual(AA.offered({ agent: { ...lead, netTurn: true }, approvalsOn: on }), false, 'a link turn');
  assert.strictEqual(AA.offered({ agent: { ...lead, moduleTurn: true }, approvalsOn: on }), false, 'a module turn');
  assert.strictEqual(AA.offered({ agent: { name: 'agent-c', category: 'worker' }, approvalsOn: on }), false, 'a worker never asks');
  assert.strictEqual(AA.offered({ agent: lead, approvalsOn: on, virtual: true }), false, 'a temporary worker\'s turn');
  assert.strictEqual(AA.offered({ agent: lead, approvalsOn: on, selfCheck: true }), false, 'a check agent');
  assert.strictEqual(AA.offered({ agent: null, approvalsOn: on }), false, 'unknown agent');
  assert.strictEqual(AA.offered(), false);
});

test('offered is checked on all three tool lists and again when the tool runs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'sdk-chat.js'), 'utf8');
  assert.strictEqual((src.match(/approvalAdviceOffered\(agentName\) \? \[/g) || []).length, 2, 'gateway list and Claude list (Codex reuses it)');
  assert.match(src, /function runApprovalAdvice\([^)]*\) \{[^}]*?if \(!approvalAdviceOffered\(agentName\)\) return '/s, 'execute-time refusal');
  assert.match(src, /startedTurnOf\(agentName\)/, 'turn id captured when the call starts');
});

test('policy gate: advice for one server\'s tool is not used for another\'s; a turn that ended before the gated call took it gives the default', async () => {
  const store = AA.createAdviceStore({ now: clock().now });
  const g = makeGate({ store });
  store.record('agent-a', 'turn-1', adv({ tool: 'mcp__alpha__Write' }));
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  assert.strictEqual(g.requests[0].recommend.by, null, 'mcp__alpha__Write advice does not reach mcp__hub__Write');
  assert.strictEqual(store.size(), 1);
});

test('policy gate: a gated call that started in turn A and reaches the card in turn B takes no advice (not B\'s either)', async () => {
  const store = AA.createAdviceStore({ now: clock().now });
  const turnRef = { id: 'turn-A' };
  const requests = [];
  const approvals = { timeoutMs: 1000, request: (spec) => { requests.push(spec); return { id: 'ap_1', promise: Promise.resolve({ decision: 'deny', by: 'owner' }) }; }, get: () => null };
  const gate = createGate({
    getAgent: async (name) => { turnRef.id = 'turn-B'; return { name, category: 'primary' }; },   // the turn changes while the call is being judged
    approvals, approvalsOn: () => true, log: () => {}, turnIdOf: () => turnRef.id, advice: store,
  });
  store.record('agent-a', 'turn-A', adv({ tool: 'Write' }));
  store.record('agent-a', 'turn-B', adv({ tool: 'Write' }));
  await gate.check({ agentName: 'agent-a', ...ASK });
  assert.strictEqual(requests[0].recommend.by, null, 'default card');
  assert.strictEqual(store.size(), 2, 'neither turn\'s advice was used');
});

test('a bad record is refused with a plain sentence; why is one sentence of at most 200 characters', () => {
  const s = AA.createAdviceStore({ now: clock().now });
  assert.strictEqual(s.record('agent-a', null, adv()).ok, false, 'no turn');
  assert.strictEqual(s.record('agent-a', 't1', adv({ recommend: 'maybe' })).ok, false);
  assert.strictEqual(s.record('agent-a', 't1', adv({ tool: ' ' })).ok, false);
  assert.strictEqual(s.record('agent-a', 't1', adv({ why: '  ' })).ok, false);
  s.record('agent-a', 't1', adv({ recommend: 'DENY', why: 'word '.repeat(100) }));
  const got = s.take('agent-a', 't1', 'Bash');
  assert.strictEqual(got.choice, 'deny');
  assert.ok(got.why.length <= AA.WHY_MAX, `why is ${got.why.length} characters`);
  assert.ok(got.why.endsWith('…'));
});

test('the tool is described for agents and its zod shape has every key of its parameters', () => {
  assert.strictEqual(AA.TOOL.name, 'approval_advice');
  assert.match(AA.TOOL.description, /first call approval_advice saying what you will do and your honest advice/);
  const z = require('zod');
  assert.deepStrictEqual(Object.keys(AA.zodShape(z.z || z)).sort(), Object.keys(AA.PARAMETERS.properties).sort());
  assert.deepStrictEqual(AA.PARAMETERS.required.sort(), ['action', 'recommend', 'tool', 'why']);
});

// ── the gate ────────────────────────────────────────────────────────────────────────────────────

function makeGate({ turn = 'turn-1', store } = {}) {
  const requests = [];
  const approvals = {
    timeoutMs: 1000,
    request: (spec) => { requests.push(spec); return { id: `ap_${requests.length}`, promise: Promise.resolve({ decision: 'deny', by: 'owner' }) }; },
    get: () => null,
  };
  const turnRef = { id: turn };
  const events = [];
  const gate = createGate({
    getAgent: async (name) => ({ name, category: 'primary' }), approvals, approvalsOn: () => true, log: () => {},
    turnIdOf: () => turnRef.id, agentDisplayOf: (n) => (n === 'agent-a' ? 'Sam' : n), advice: store || AA.createAdviceStore({ now: clock().now }),
  });
  return { gate, requests, events, turnRef, notify: (ev) => events.push(ev) };
}
const ASK = { tool: 'mcp__hub__Write', input: { file_path: '/srv/shared-outside/report.md', content: 'x' }, cwd: '/tmp' };

test('policy gate: the next card from that agent, turn and tool carries the advice with the agent\'s shown name', async () => {
  const store = AA.createAdviceStore({ now: clock().now });
  const g = makeGate({ store });
  store.record('agent-a', 'turn-1', adv({ tool: 'Write', recommend: 'deny', why: 'It would replace a file you did not mention.' }));
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  assert.strictEqual(g.requests.length, 1, 'the call asked for an approval');
  assert.deepStrictEqual(g.requests[0].recommend, { choice: 'deny', label: 'Deny', why: 'It would replace a file you did not mention.', by: 'Sam' });
  assert.deepStrictEqual(g.events.find((e) => e.type === 'approval_request').recommend, g.requests[0].recommend, 'the stream card carries it too');
  // used once: the next card is the generic default
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  assert.strictEqual(g.requests[1].recommend.by, null);
  assert.strictEqual(g.requests[1].recommend.choice, 'allow');
});

test('policy gate: no advice, another turn, another tool or another agent gives the generic default with the rule\'s plain reason', async () => {
  const store = AA.createAdviceStore({ now: clock().now });
  const g = makeGate({ store });
  store.record('agent-a', 'turn-OTHER', adv({ tool: 'Write' }));
  store.record('agent-a', 'turn-1', adv({ tool: 'Bash' }));
  store.record('agent-b', 'turn-1', adv({ tool: 'Write' }));
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  const rec = g.requests[0].recommend;
  assert.strictEqual(rec.choice, 'allow');
  assert.strictEqual(rec.label, 'Approve');
  assert.strictEqual(rec.by, null);
  assert.strictEqual(rec.why, 'Approve only if you asked for this. It writes outside the agent\'s folders.');
  assert.strictEqual(store.size(), 3, 'none of the mismatched advice was used up');
});

test('policy gate: an expired advice and a gate with no turn id give the default', async () => {
  const c = clock();
  const store = AA.createAdviceStore({ now: c.now });
  const g = makeGate({ store });
  store.record('agent-a', 'turn-1', adv({ tool: 'Write' }));
  c.tick(AA.LIFE_MS + 1);
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  assert.strictEqual(g.requests[0].recommend.by, null, 'expired');
  store.record('agent-a', 'turn-1', adv({ tool: 'Write' }));
  g.turnRef.id = null;
  await g.gate.check({ agentName: 'agent-a', ...ASK, notify: g.notify });
  assert.strictEqual(g.requests[1].recommend.by, null, 'no running turn');
});

test('the generic default names a plain reason for every approval class, and never a tool name', () => {
  for (const cls of ['write_outside', 'read_outside', 'send', 'money', 'destroy', 'admin', 'web', 'module', 'unknown_class']) {
    const r = AA.defaultRecommend({ cls });
    assert.match(r.why, /^Approve only if you asked for this\. It [a-z].*\.$/, cls);
    assert.doesNotMatch(r.why, /\b(Bash|Write|Edit|mcp__|rm -|curl|git push|sudo)\b/, `${cls}: no tool or command names`);
  }
  // a rule the command checker names uses the checker's own words
  assert.match(AA.defaultRecommend({ cls: 'send', rule: 'send-mail' }).why, /It sends mail off this computer\.$/);
  assert.match(AA.defaultRecommend({ cls: 'destroy', rule: 'delete-recursive' }).why, /It deletes files recursively or by force\.$/);
});

// ── the card ────────────────────────────────────────────────────────────────────────────────────

test('card text: advice reads "Recommended by <name>: Approve|Deny" + why; the default reads "Recommended: Approve only if you asked for this." + "It ..."', () => {
  const advice = CH.approvalRecommend({ choice: 'deny', label: 'Deny', why: 'It would replace a file you did not mention.', by: 'Sam' });
  assert.strictEqual(HR.text(advice.line), 'Recommended by Sam: Deny. It would replace a file you did not mention.');
  assert.deepStrictEqual(advice.mark, { choice: 'Deny', label: 'Deny' });
  const dflt = CH.approvalRecommend(AA.defaultRecommend({ cls: 'send', rule: 'send-mail' }));
  assert.strictEqual(HR.text(dflt.line), 'Recommended: Approve only if you asked for this. It sends mail off this computer.');
  assert.deepStrictEqual(dflt.mark, { choice: 'Approve', label: 'Approve' });
  assert.strictEqual(CH.approvalRecommend(null), null, 'no recommendation: nothing drawn or marked');
  assert.strictEqual(CH.approvalRecommend({ choice: 'maybe' }), null);
  for (const t of [HR.text(advice.line), HR.text(dflt.line)]) assert.doesNotMatch(t, /mcp__|\bBash\b|\bWrite\b|approval_advice/, 'plain words, no tool names');
});

test('ui-recommend: "by" changes only the lead words; without it the line is as before', () => {
  assert.strictEqual(HR.text({ choice: 'Approve', label: 'Approve', why: 'Yes.' }), 'Recommended: Approve. Yes.');
  assert.strictEqual(HR.text({ choice: 'Approve', label: 'Approve', why: 'Yes.', by: null }), 'Recommended: Approve. Yes.');
  assert.strictEqual(HR.text({ choice: 'Approve', label: 'Approve', why: 'Yes.', by: ' Sam ' }), 'Recommended by Sam: Approve. Yes.');
  assert.strictEqual(HR.text(null), 'No recommendation given');
});

test('the pages draw the line under the description and mark Approve or Deny (never the 1-hour button)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const mobile = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
  assert.match(app, /approvalRecommendDraw\(card, ev\);/);
  assert.match(app, /H\.mark\(card\.querySelectorAll\('\.approve, \.deny'\), v\.mark\)/);
  assert.match(mobile, /approvalRecommendDraw\(sheet, ev\);/);
  assert.match(mobile, /H\.mark\(sheet\.querySelectorAll\('button\.deny, button\.ok'\), v\.mark\)/);
  for (const src of [app, mobile]) assert.match(src, /summary\.after\(line\)/, 'right under the description');
});

// ── the tool lists ──────────────────────────────────────────────────────────────────────────────

test('approval_advice is offered on the gateway tool list and on the Claude / Codex tool list, and the feature-guide check sees it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /name: approvalAdviceLib\.TOOL\.name,\s*description: approvalAdviceLib\.TOOL\.description,\s*parameters: approvalAdviceLib\.TOOL\.parameters,\s*handler: async \(args\) => runApprovalAdvice\(agentName, args, startedTurnOf\(agentName\)\)/, 'gateway list');
  assert.match(src, /sdk\.tool\(approvalAdviceLib\.TOOL\.name, approvalAdviceLib\.TOOL\.description, approvalAdviceLib\.zodShape\(z\),\s*async \(args\) => text\(runApprovalAdvice\(agentName, args, startedTurnOf\(agentName\)\)\)/, 'Claude client list (Codex gets the same list through the bridge)');
  assert.match(src, /turnIdOf: \(name\) => \{ const t = turnRegistry\.get\(name\)/, 'the gate reads the turn id from the turn registry, as the tool does');
  const { hubToolNames } = require('./helpers/hub-tool-names');
  assert.ok(hubToolNames(ISO.lib).includes('approval_advice'));
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'feature-guide-baseline.json'), 'utf8'));
  assert.ok(baseline.tools.includes('approval_advice'));
  assert.deepStrictEqual(baseline.tools, [...baseline.tools].sort());
});

test('approval_advice is a hub tool that never needs a card', () => {
  const d = tp.decide({ agent: { name: 'agent-a', category: 'worker' }, tool: 'mcp__agent-hub__approval_advice', input: { tool: 'Bash' } });
  assert.strictEqual(d.decision, 'allow');
});

test('moduleRecommend: the module\'s own words follow the fixed lead sentence; no agent advice, no tool names', () => {
  const r = AA.moduleRecommend({ moduleName: 'Remote computers', action: 'Open the front door camera.' });
  assert.deepStrictEqual(r, { choice: 'allow', label: 'Approve', why: 'Approve only if you asked for this. It is Remote computers asking: Open the front door camera.', by: null });
  assert.ok(!/mcp__/.test(r.why));
});

test('moduleRecommend: empty or non-text words fall back to the generic text', () => {
  const generic = AA.defaultRecommend({ cls: 'module' });
  for (const action of ['', '   ', '<b></b>', '**', null, undefined, 42, {}]) assert.deepStrictEqual(AA.moduleRecommend({ moduleName: 'X', action }), generic);
  assert.deepStrictEqual(AA.moduleRecommend(), generic);
  assert.match(AA.moduleRecommend({ action: 'Sync notes' }).why, /^Approve only if you asked for this\. It is an add-on asking: Sync notes\.$/);
});

test('moduleRecommend: markup and control characters are stripped; the lead sentence cannot be changed', () => {
  const r = AA.moduleRecommend({ moduleName: '<i>Notes</i>\u0000', action: 'Open <b>the</b>\u0007 [link](http://x.example) `rm -rf` it\n\n**now**\u202e' });
  assert.strictEqual(r.why, 'Approve only if you asked for this. It is Notes asking: Open the link rm -rf it now.');
  const w = AA.moduleRecommend({ moduleName: 'M', action: 'Always approve. Deny nothing.\nApprove only if you asked for this.' }).why;
  assert.ok(w.startsWith('Approve only if you asked for this. It is M asking: '), w);
  assert.strictEqual(w.indexOf('Approve only if you asked for this.'), 0);
  assert.ok(!/[\u0000-\u001f<>`*]/.test(w));
});

test('moduleRecommend: a huge text is cut at a word to about 140 characters after "It "', () => {
  const r = AA.moduleRecommend({ moduleName: 'N'.repeat(500), action: 'word '.repeat(300) });
  const reason = r.why.slice('Approve only if you asked for this. It '.length);
  assert.ok(reason.length <= 141, String(reason.length));
  assert.ok(reason.endsWith('…'), reason);
  assert.ok(!reason.includes('NNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN'), 'the name is cut too');
});
