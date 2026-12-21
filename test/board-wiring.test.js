'use strict';
// Team boards, the wiring in lib/sdk-chat.js: the five tools are offered only while behaviour change 'team-boards' is on and only for a
// real agent's own turn (never a temporary worker, a module or net turn, a tiger team member, an agent kept to itself), on the gateway
// list and on the Claude client list (Codex reuses it), re-checked in every handler; the member-check context is built from the real
// functions; the per-turn line shows unread notes. lib/ comes from a throwaway install.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('board-wiring-');
const L = (p) => require(path.join(ISO.lib, p));
const NAMES = ['board_list', 'board_read', 'board_post', 'board_create', 'board_members'];
const MEDICAL = path.join(ISO.home, 'medical');

fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'zz_lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/default' },
  { name: 'zz_ana', display: 'Ana', category: 'specialist', reportsTo: 'zz_lead', model: 'claude-sdk/default' },
  { name: 'zz_bo', display: 'Bo', category: 'specialist', reportsTo: 'zz_ana', model: 'claude-sdk/default' },
  { name: 'zz_cy', display: 'Cy', category: 'primary', model: 'claude-sdk/default' },
  { name: 'zz_kept', display: 'Kept', category: 'primary', isolated: true, model: 'claude-sdk/default' },
  { name: 'zz_doc', display: 'Doc', category: 'primary', model: 'claude-sdk/default', policy: { roots: [MEDICAL] } },
  { name: 'zz_kim', display: 'Kim', category: 'primary', owner: 'u-kim', model: 'claude-sdk/default' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const bc = L('behaviour-changes');
let on = true;
bc.isOn = (id) => (id === 'team-boards' ? on : false);   // forced; the real state file is not involved
const sdkChat = L('sdk-chat');
const BT = L('board-tools');
const TB = L('team-boards');
const tw = L('temporal-workers');
const bridge = L('codex-cli/bridge');
const iso = L('isolation');
const W = sdkChat.__boards;
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'board-wiring-'));
let clock = 0;
const store = TB.createBoards({ dir, whoIs: (n) => ({ identity: 'box:' + n, pool: null }), now: () => (clock += 1000) });
BT.setStoreForTest(store);
after(() => { BT.setStoreForTest(null); on = true; });

const gwNames = (agent, depth = 0, tiger = false) => sdkChat.__forOwner.getWorkspaceTools(agent, null, depth, tiger).map((t) => t.name);
const mcpNames = async (agent, opts = {}) => (await sdkChat.__settingsTool.buildHubMcpServer(agent, null, bridge.collectingSdk, { consultationDepth: 0, ...opts })).tools.map((t) => t.name);
const has = (names) => NAMES.every((n) => names.includes(n));
const none = (names) => NAMES.every((n) => !names.includes(n));

test('on: a real agent gets the five tools on the gateway list and on the Claude / Codex list', async () => {
  on = true;
  assert.ok(has(gwNames('zz_lead')), 'gateway');
  assert.ok(has(await mcpNames('zz_lead')), 'Claude client list');
  assert.ok(has(gwNames('zz_ana')), 'any real agent, not only the lead');
  assert.ok(has(gwNames('zz_lead', 1)), 'a consultation turn is the agent\'s own turn too');
  const gw = sdkChat.__forOwner.getWorkspaceTools('zz_lead', null, 0).filter((t) => NAMES.includes(t.name));
  for (const t of gw) { assert.equal(typeof t.handler, 'function'); assert.equal(t.parameters.type, 'object'); assert.ok(t.description.length > 40); }
  // the Codex bridge lists exactly the Claude list
  const srv = await sdkChat.__settingsTool.buildHubMcpServer('zz_lead', null, bridge.collectingSdk, { consultationDepth: 0 });
  assert.ok(has(srv.tools.map((t) => t.name)));
});

test('off: no tool on either list, and a handler kept from before refuses at call time', async () => {
  on = true;
  const handlers = Object.fromEntries(sdkChat.__forOwner.getWorkspaceTools('zz_lead', null, 0).filter((t) => NAMES.includes(t.name)).map((t) => [t.name, t.handler]));
  on = false;
  assert.ok(none(gwNames('zz_lead')));
  assert.ok(none(await mcpNames('zz_lead')));
  for (const n of NAMES) assert.equal(await handlers[n]({ board: 'x', title: 't', body: 'b', name: 'n', members: [] }), BT.TEXT.notOpen, n);
  on = true;
});

test('never for a temporary worker, a module or net turn, a tiger team member, an ephemeral turn or an agent kept to itself', async () => {
  on = true;
  const worker = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/default' });
  try {
    assert.equal(W.offered(worker.id), false);
    assert.ok(none(gwNames(worker.id)));
  } finally { tw.releaseVirtual(worker.id); }
  const net = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/default', kind: 'module-turn', net: { link: 'lk-1' }, moduleTurn: { moduleId: 'm', tools: [] } });
  try { assert.equal(W.offered(net.id), false, 'a net turn'); } finally { tw.releaseVirtual(net.id); }
  assert.equal(W.offered('zz_lead', { tigerTeam: true }), false);
  assert.ok(none(gwNames('zz_lead', 0, true)), 'tiger team member');
  assert.equal(W.offered('zz_lead', { ephemeral: true }), false);
  assert.ok(none(await mcpNames('zz_lead', { tigerTeam: true })));
  assert.ok(none(await mcpNames('zz_lead', { ephemeral: true })));
  assert.equal(W.offered('zz_kept'), false, 'kept to itself');
  assert.ok(none(gwNames('zz_kept')));
  assert.equal(W.offered('nobody'), false, 'not an agent of this install');
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /temporalWorkers\.isVirtual\(agentName\) \|\| linkedRecord\(agentName\) \|\| isIsolatedTurn\(agentName\)/, 'a linked agent (another install) never gets them');
});

test('the handlers of a live tool run the real store; the call re-checks the turn', async () => {
  on = true;
  const create = sdkChat.__forOwner.getWorkspaceTools('zz_lead', null, 0).find((t) => t.name === 'board_create');
  const out = await create.handler({ name: 'Wired', purpose: 'check', members: ['zz_ana'] });
  assert.match(out, /Board tb-[0-9a-f]{8} started\. On it: zz_lead, zz_ana\./);
  assert.match(out, /<untrusted-data id="[a-z2-7]{10}" source="board_tools teamboardreply">\nBoard "Wired" \(id tb-[0-9a-f]{8}\)\. Members: zz_lead, zz_ana\.\n<\/untrusted-data id="[a-z2-7]{10}">/, 'the name and members are inside the wrap');
  const list = sdkChat.__forOwner.getWorkspaceTools('zz_ana', null, 0).find((t) => t.name === 'board_list');
  assert.match(await list.handler({}), /Wired/);
  const post = sdkChat.__forOwner.getWorkspaceTools('zz_lead', null, 0).find((t) => t.name === 'board_post');
  assert.match(await post.handler({ board: 'Wired', title: 'Hi', body: 'note' }), /Posted note 1/);
});

test('tool policy and isolation lists: board_list and board_read read; the other three write inside; all five denied to an agent kept to itself', () => {
  const tp = L('tool-policy');
  for (const n of ['board_list', 'board_read']) assert.equal(tp.decide({ agent: { name: 'a', category: 'worker' }, tool: `mcp__agent-hub__${n}`, input: {} }).decision, 'allow', n);
  const src = fs.readFileSync(path.join(ISO.lib, 'tool-policy.js'), 'utf8');
  assert.match(src, /const HUB_READ = new Set\([^;]*'board_list', 'board_read'\]\)/);
  assert.match(src, /const HUB_WRITE_INSIDE = new Set\([^;]*'board_post', 'board_create', 'board_members'/);
  for (const n of NAMES) { assert.ok(iso.ISOLATED_DENIED_TOOLS.includes(n), n); assert.ok(iso.isDeniedTool(n)); assert.ok(iso.isDeniedTool(`mcp__agent-hub__${n}`)); }
  const untainted = L('settings-tool').UNTAINTED_TOOLS;
  for (const n of NAMES) assert.equal(untainted.has(n), false, `${n} is not in the untainted list: board_read brings other agents' text in, so a board tool taints the turn like any outside text`);
  const names = require('./helpers/hub-tool-names').hubToolNames(ISO.lib);
  for (const n of NAMES) assert.ok(names.includes(n), `${n} is seen by the feature-guide coverage`);
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'feature-guide-baseline.json'), 'utf8'));
  for (const n of NAMES) assert.ok(base.tools.includes(n), `${n} is in the baseline`);
  assert.deepEqual(base.tools, [...base.tools].sort());
});

test('card kind: the owner card of a board is a known kind with its label', () => {
  assert.ok(L('card-reason').KINDS.includes('team_board'));
  assert.ok(L('ui-card-header').HUB_CONFIRM.has('team_board'));
});

// ── the member-check context, from the real functions ─────────────────────────────────────────────────────────

test('memberCtx: exists, owner pool, kept to itself, protected team, consult wall, team tree', async () => {
  const ctx = await W.memberCtx('zz_lead', ['zz_ana', 'zz_cy', 'zz_kept', 'zz_kim', 'zz_doc', 'ghost']);
  assert.equal(ctx.exists('zz_ana'), true);
  assert.equal(ctx.exists('ghost'), false);
  assert.equal(ctx.linkedOrTemporary('zz_ana'), false);
  const worker = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/default' });
  try { assert.equal(ctx.linkedOrTemporary(worker.id), true); } finally { tw.releaseVirtual(worker.id); }
  assert.equal(ctx.ownerOf('zz_lead'), null, 'infrastructure / admin side');
  assert.equal(ctx.ownerOf('zz_kim'), 'u-kim', 'a member\'s agents have their own pool');
  assert.equal(ctx.isolated('zz_kept'), true);
  assert.equal(ctx.isolated('zz_ana'), false);
  assert.equal(ctx.protectedTeamOf('zz_doc'), 'medical');
  assert.equal(ctx.protectedTeamOf('zz_ana'), null);
  assert.equal(ctx.keptOnBox('zz_doc'), true);
  assert.equal(ctx.keptOnBox('zz_ana'), false);
  assert.equal(ctx.consultAllowed('zz_lead', 'zz_ana'), true);
  assert.equal(ctx.consultAllowed('zz_lead', 'zz_kept'), false, 'kept to itself: the consult wall says no');
  assert.equal(ctx.consultAllowed('zz_lead', 'zz_kim'), false, 'another person\'s agent');
  assert.equal(ctx.consultAllowed('zz_lead', 'zz_bo'), false, 'only the asked pairs are known (creator, candidate): any other pair answers no');
  assert.equal(ctx.sameTeam('zz_lead', 'zz_bo'), true, 'bo reports to ana who reports to lead');
  assert.equal(ctx.sameTeam('zz_lead', 'zz_cy'), false);
  assert.equal(ctx.reportingLine('zz_lead', 'zz_ana'), true);
  assert.equal(ctx.reportingLine('zz_bo', 'zz_lead'), true, 'above or below, any level');
  assert.equal(ctx.reportingLine('zz_lead', 'zz_cy'), false);
});

test('memberCtx + memberCheck: the real verdicts for the install\'s agents', async () => {
  const names = ['zz_ana', 'zz_bo', 'zz_cy', 'zz_kept', 'zz_kim', 'zz_doc', 'ghost'];
  const ctx = await W.memberCtx('zz_lead', names);
  const v = (n) => TB.memberCheck('zz_lead', n, ctx).verdict;
  assert.deepEqual(names.map(v), ['ok', 'ok', 'card', 'refuse', 'refuse', 'card', 'refuse']);
  assert.equal(TB.memberCheck('zz_lead', 'zz_doc', ctx).recommend, 'no');
  assert.equal(TB.memberCheck('zz_lead', 'zz_cy', ctx).recommend, 'yes', 'consult allowed, just not on the team');
});

// ── the per-turn line ─────────────────────────────────────────────────────────────────────────────────────

test('per-turn line: unread boards only, at most three lines, nothing when off or for a worker', () => {
  on = true;
  const mk = (name) => store.create({ name, purpose: 'p', members: ['zz_lead', 'zz_ana'], createdBy: 'zz_lead', owner: null }).board;
  const fresh = ['L1', 'L2', 'L3', 'L4'].map(mk);
  assert.equal(W.line('zz_lead'), '', 'no unread notes: no line');
  for (const b of fresh) store.post(b.id, { author: 'zz_ana', title: 't', body: 'b' });
  const lines = W.line('zz_lead').split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^A team board you are on \(id tb-[0-9a-f]{8}\) has 1 new note\. Use board_read with that id to see it\.$/);
  assert.equal(W.line('zz_cy'), '', 'not a member');
  on = false;
  assert.equal(W.line('zz_lead'), '', 'off');
  on = true;
  const worker = tw.createVirtual({ parent: 'zz_lead', model: 'claude-sdk/default' });
  try { assert.equal(W.line(worker.id), ''); } finally { tw.releaseVirtual(worker.id); }
  assert.equal(W.line('zz_kept'), '');
  assert.equal(W.line('zz_lead', { ephemeral: true }), '');
  store.read(fresh[0].id, { reader: 'zz_lead' });
  assert.equal(W.line('zz_lead').split('\n').length, 3, 'reading one board takes its line away; the next unread one fills the gap');
});

test('per-turn line: added at the three prompt sites like the model-awareness line, never at the system prompt', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.equal((src.match(/boardsLineFor\(agentName, \{ ephemeral: maEphemeral \}\)/g) || []).length, 3, 'gateway, Claude client, Codex');
  assert.match(src, /modelLine: gwModelLine, boardsLine: gwBoardsLine \}\)/, 'gateway: annotateForContext puts it right after the model line');
  assert.match(src, /contextPrefix \+= `\$\{boardsLine\}\\n`/, 'Claude client: in the context prefix of the message');
  assert.match(src, /prompt = prompt\.slice\(0, bAt\) \+ `\$\{boardsLine\}\\n` \+ prompt\.slice\(bAt\)/, 'Codex: after the local time tag');
  assert.match(src, /gwBoardsLine = recoveryCall \? '' :/, 'a recovery call keeps the lines of its first call');
});

test('gateway: annotateForContext puts the boards line right after the model line, both after the local time tag', () => {
  const { annotateForContext } = sdkChat.__cache;
  const msgs = [{ role: 'user', content: 'hello' }];
  const out = annotateForContext(msgs, { timeZone: 'America/New_York', modelLine: 'MODEL LINE', boardsLine: 'Team board "X": 2 new notes. Use board_read to see them.', now: Date.parse('2026-12-21T12:00:00Z') });
  const text = typeof out[0].content === 'string' ? out[0].content : out[0].content.map((p) => p.text || '').join('');
  const lines = text.split('\n');
  assert.match(lines[0], /local_time/);
  assert.equal(lines[1], 'MODEL LINE');
  assert.equal(lines[2], 'Team board "X": 2 new notes. Use board_read to see them.');
  const without = annotateForContext(msgs, { timeZone: 'America/New_York', now: Date.parse('2026-12-21T12:00:00Z') });
  assert.doesNotMatch(JSON.stringify(without), /Team board/);
});
