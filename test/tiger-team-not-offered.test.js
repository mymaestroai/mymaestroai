'use strict';
// Tiger Team is no longer offered (owner decision 2026-11-28; lib/tiger-team-offered). The engine stays in the code, but with
// the switch off: every Tiger Team route and the page answer 404, the start tool and the rounds tool are in no agent's tool
// list, no prompt text tells an agent about Tiger Teams, and a model that still calls the tool by name starts nothing.
// This file never switches it on (no _setOfferedForTests(true)): OFF is the shipped state.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const offeredMod = require('../lib/tiger-team-offered');
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const sdk = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');

test('the switch is off by default and only the test hook can change it (no setting, no env var)', () => {
  assert.equal(offeredMod.offered(), false);
  const src = fs.readFileSync(path.join(__dirname, '../lib/tiger-team-offered.js'), 'utf8');
  assert.ok(!/process\.env|getSetting|require\(/.test(src.replace(/^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')), 'nothing outside this file decides it');
  assert.deepEqual(Object.keys(offeredMod).sort(), ['_setOfferedForTests', 'offered']);
  offeredMod._setOfferedForTests('yes');   // only a literal true switches it on
  assert.equal(offeredMod.offered(), false);
});

// The gate in handleHttpRequest, run on its own: first thing after the path is read, before any sign-in or origin check.
function gate() {
  const start = server.indexOf("  if ((pathname === '/tiger-team'");
  const end = server.indexOf('\n  }\n', start) + 4;
  assert.ok(start > 0 && end > start);
  const calls = [];
  const ctx = { require: p => { assert.equal(p, './lib/tiger-team-offered'); return offeredMod; }, jsonResponse: (res, code, body) => { calls.push([code, body]); return 'answered'; } };
  vm.createContext(ctx);
  const run = vm.runInContext('(function (pathname, res) {' + server.slice(start, end) + ' return "fell through"; })', ctx);
  return { run, calls };
}

test('every Tiger Team route and the page answer 404 first, whatever the method or sign-in', () => {
  const { run, calls } = gate();
  const routes = new Set(['/tiger-team', '/tiger-team.html', '/api/tiger-team/anything']);
  for (const m of server.matchAll(/'(\/api\/tiger-team[^']*)'/g)) routes.add(m[1]);
  assert.ok(routes.size > 12, 'the route list was read from server.js: ' + routes.size);
  for (const r of routes) {
    calls.length = 0;
    assert.equal(run(r, {}), 'answered', r);
    assert.equal(JSON.stringify(calls), JSON.stringify([[404, { error: 'Not found' }]]), r);
  }
  for (const other of ['/api/agents', '/', '/api/tigers', '/tiger-teams']) assert.equal(run(other, {}), 'fell through', other + ' is not touched');
});

test('no Tiger Team path in server.js is outside what the gate covers', () => {
  // Every route string that names tiger-team starts with /api/tiger-team or is the /tiger-team page.
  for (const m of server.matchAll(/pathname(?:\.startsWith\()?\s*(?:===\s*)?'([^']*tiger-team[^']*)'/g)) assert.match(m[1], /^\/(api\/)?tiger-team/, m[1]);
  for (const m of server.matchAll(/\['(\/api\/tiger-team[^\]]*)\]/g)) assert.ok(m[1].startsWith('/api/tiger-team'));
  const gateAt = server.indexOf("  if ((pathname === '/tiger-team'");
  const firstRoute = server.indexOf("pathname === '/api/tiger-team/inject'");
  assert.ok(gateAt > 0 && gateAt < firstRoute);
  // and it sits before the origin check and the sign-in gate
  assert.ok(gateAt < server.indexOf('crossOriginRefusal(req, pathname)'));
  assert.ok(gateAt < server.indexOf('hubAuth.identify(', gateAt));
});

test('with the switch on the gate lets the routes through (so the engine tests still reach them)', () => {
  const { run } = gate();
  offeredMod._setOfferedForTests(true);
  try { assert.equal(run('/api/tiger-team/start', {}), 'fell through'); assert.equal(run('/tiger-team', {}), 'fell through'); }
  finally { offeredMod._setOfferedForTests(false); }
});

test('the page is not a web resource: lib/static-files answers null for tiger-team.html', () => {
  const sf = require('../lib/static-files');
  assert.equal(sf.resolve('/tiger-team.html'), null);
  assert.equal(sf.resolve('/tiger-team.html', '/nonexistent-root'), null);
  assert.ok(sf.resolve('/help.html'), 'other pages are unchanged');
  offeredMod._setOfferedForTests(true);
  try { assert.ok(sf.resolve('/tiger-team.html')); } finally { offeredMod._setOfferedForTests(false); }
});

// buildAllTools (the gateway path's tool list and handlers), extracted from the source with stubs for everything around it.
function buildTools({ tigerTeam = false } = {}) {
  const start = sdk.indexOf('async function buildAllTools(');
  const end = sdk.indexOf("/** The gateway loop's handlers, each wrapped", start);
  const sent = [];
  const ctx = {
    require, console: { log() {}, warn() {}, error() {} }, path, fs, __dirname: path.join(__dirname, '../lib'), JSON, Object, Map, Array,
    BUILTIN_TOOLS: require('../lib/provider-tools').BUILTIN_TOOLS,
    getWorkspaceTools: () => [], temporalWorkers: { getVirtual: () => null }, isIsolatedTurn: () => false,   // isolated agents (lib/isolation) add a kept check
    hubToolsLib: { TOOL_NAMES: [], READ_ONLY_HELPER_BASH: '' }, handsForTurn: async () => { throw new Error('no hands in this test'); },
    connectorsLib: { getConnectors: () => ({ toolSpecsFor: async () => [], wrappedSkillIds: () => [] }) },
    getSkillTools: async () => ({ openaiTools: [], handlers: new Map() }), handOffOfTurn: () => false, wrapToolHandlersForSettings() {},
    isMemberTurn: () => false, resolveVirtualAgent: () => null, isLeadAgent: () => false, getAgents: async () => [],
    normalizeMaxRounds: v => v, sendSSE: (...a) => { sent.push(a); return true; }, makeChunk: (...a) => a,
    ttOffered: offeredMod.offered,
    browserToolsLib: { getBrowserTools: () => ({ prepare: async () => false, offered: () => false }), TOOLS: [] }, isNetTurnName: () => false,   // buildAllTools now asks the sealed browser's gate (lib/browser-tools): not granted here
  };
  vm.createContext(ctx);
  vm.runInContext(sdk.slice(start, end) + '\nthis.buildAllTools = buildAllTools;', ctx);
  return { build: () => ctx.buildAllTools('lead', { writableEnded: false }, 0, tigerTeam), sent };
}

test('no agent has start_tiger_team or request_additional_rounds: not for a lead turn, not for a coordinator turn', async () => {
  for (const tigerTeam of [false, true]) {
    const { build } = buildTools({ tigerTeam });
    const { openaiTools } = await build();
    const names = openaiTools.map(t => t.function.name);
    assert.ok(names.includes('Bash') || names.length > 0, 'the list itself is built');
    assert.ok(!names.includes('start_tiger_team'), 'start tool, tigerTeam=' + tigerTeam);
    assert.ok(!names.includes('request_additional_rounds'), 'rounds tool, tigerTeam=' + tigerTeam);
    assert.ok(!names.some(n => /tiger/i.test(n)));
    assert.ok(!openaiTools.some(t => /tiger/i.test(JSON.stringify(t))), 'no tool description mentions Tiger Team');
  }
});

test('a model that still calls start_tiger_team gets a plain error and nothing starts', async () => {
  const { build, sent } = buildTools();
  const { handlers } = await build();
  const h = handlers.get('start_tiger_team');
  assert.equal(typeof h, 'function');
  const out = await h({ objective: 'investigate', coordinator: 'lead', participants: ['a', 'b'] });
  assert.equal(out, 'Error: Tiger Team is no longer offered.');
  assert.equal(sent.length, 0, 'no open_tiger_team event was sent');
  assert.equal(handlers.has('request_additional_rounds'), false);
});

test('with the switch on the start tool is back (the engine tests use this)', async () => {
  offeredMod._setOfferedForTests(true);
  try {
    const { build } = buildTools({ tigerTeam: true });
    const names = (await build()).openaiTools.map(t => t.function.name);
    assert.ok(names.includes('start_tiger_team') && names.includes('request_additional_rounds'));
  } finally { offeredMod._setOfferedForTests(false); }
});

test('the system prompt rules and the tool-routing prompt carry no Tiger Team text', async () => {
  // The always-on rules block of the agent prompt (starts at the NO NARRATION FILLER section).
  const at = sdk.indexOf(' NO NARRATION FILLER\n');
  const from = sdk.lastIndexOf('systemPrompt += `', at);
  const to = sdk.indexOf('`;', at) + 2;
  assert.ok(from > 0 && to > from);
  const run = (on) => {
    const ctx = { systemPrompt: '', ttOffered: () => on }; vm.createContext(ctx);
    vm.runInContext(sdk.slice(from, to), ctx); return ctx.systemPrompt;
  };
  const off = run(false);
  assert.ok(off.length > 1000 && /DATA SOURCE FAILURES/.test(off));
  assert.ok(!/tiger/i.test(off), 'off: no Tiger text in the rules');
  assert.match(off, /ALL contexts \(chat, consultations, scheduled tasks\)/);
  assert.match(run(true), /In Tiger Teams/, 'on: the engine text is unchanged');
  // The classifier prompt that lists tool categories.
  const ps = sdk.indexOf('async function prescanTools(');
  const pe = sdk.indexOf('\n}\n', ps) + 3;
  const seen = [];
  const ctx = { Object, console: { log() {}, warn() {} }, TOOL_CATEGORIES: { slack: /x/, tiger_team: /^start_tiger_team$/ }, ALWAYS_INCLUDE: [], ttOffered: () => false,
    chatCompletion: async (m, msgs) => { seen.push(JSON.stringify(msgs)); return { choices: [{ message: { content: '[]' } }] }; },
    filterToolsByCategories: (t) => t, JSON, Array };
  vm.createContext(ctx);
  vm.runInContext(sdk.slice(ps, pe) + '\nthis.prescanTools = prescanTools;', ctx);
  await ctx.prescanTools('hello', []).catch(() => {});
  assert.ok(seen.length, 'the classifier prompt was built');
  assert.ok(!/multi-agent orchestration/.test(seen[0]), 'the category description is left out');
});

test('the Claude-SDK/Codex tool server (buildHubMcpServer) never had a Tiger Team tool, and chat requests cannot start a team member', () => {
  const s = sdk.indexOf('async function buildHubMcpServer(');
  const e = sdk.indexOf('\n}\n', s);
  assert.ok(!/start_tiger_team|request_additional_rounds/.test(sdk.slice(s, e)));
  assert.match(sdk, /const tiger_team = body\.tiger_team && ttOffered\(\)/);
});
