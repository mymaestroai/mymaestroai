'use strict';
// "Keep this agent to itself" (agent.isolated === true), the server-side gating: tools, reach in both directions, prompt, web.
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('isolated-agents-iso-');

const AGENTS = [
  { name: 'iso-one', display: 'Iso One', model: 'claude-sdk/claude-sonnet-5-5', category: 'worker', isolated: true },
  { name: 'plain-one', display: 'Plain One', model: 'claude-sdk/claude-sonnet-5-5', category: 'primary', lead: true },
  { name: 'plain-two', display: 'Plain Two', model: 'claude-sdk/claude-sonnet-5-5', category: 'worker' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS, null, 2));

const L = (p) => require(path.join(ISO.lib, p));
const { ISOLATED_DENIED_TOOLS, ISOLATED_REFUSAL, isDeniedTool } = L('isolation');
const access = L('access');
const { decideTurnStart } = L('turn-permissions');
const workerPolicy = L('worker-policy');
const sdkChat = L('sdk-chat');
const { buildAllTools, buildHubMcpServer } = sdkChat.__moduleTurn;
const { getWorkspaceTools } = sdkChat.__forOwner;
const { workPracticesTextFor } = sdkChat.__followUps;

const fakeRes = () => ({ events: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } });
const fakeSdk = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
const ADMINS = new Set();

// ── Tools ────────────────────────────────────────────────────────────────
test('getWorkspaceTools: none of the denied tools for an isolated agent, offered to a normal one', () => {
  const iso = getWorkspaceTools('iso-one', fakeRes()).map(t => t.name);
  for (const n of ISOLATED_DENIED_TOOLS) assert.ok(!iso.includes(n), `${n} must not be offered to an isolated agent`);
  assert.ok(iso.includes('recall'), 'its own tools stay');
  const plain = getWorkspaceTools('plain-one', fakeRes()).map(t => t.name);
  for (const n of ['consult_agent', 'list_agents', 'read_shared_memory', 'write_shared_memory', 'search_shared_memory', 'figure_lookup', 'figure_record']) assert.ok(plain.includes(n), `${n} offered to a normal agent`);
});

test('buildAllTools (the gateway loop): no denied names, no connectors or skill tools; a denied call returns the refusal', async () => {
  const iso = await buildAllTools('iso-one', fakeRes());
  const names = iso.openaiTools.map(t => t.function.name);
  for (const n of ISOLATED_DENIED_TOOLS) assert.ok(!names.includes(n), `${n} not offered`);
  for (const n of ['WebSearch', 'WebFetch']) assert.ok(names.includes(n), `${n} stays`);
  // (its shell and file tools need its box; with no Docker here they are withheld, which is the fail-closed answer)
  assert.ok(names.includes('ask_user') && names.includes('recall'), 'its own tools stay');
  for (const n of ISOLATED_DENIED_TOOLS) {
    assert.strictEqual(typeof iso.handlers.get(n), 'function', `${n} has a handler that refuses`);
    assert.strictEqual(await iso.handlers.get(n)({}), ISOLATED_REFUSAL);
  }
  const plain = await buildAllTools('plain-one', fakeRes());
  const pnames = plain.openaiTools.map(t => t.function.name);
  for (const n of ['consult_agent', 'list_agents', 'read_shared_memory', 'figure_lookup', 'figure_record']) assert.ok(pnames.includes(n), `${n} offered to a normal agent`);
  assert.notStrictEqual(await plain.handlers.get('list_agents')({}).catch(() => 'x'), ISOLATED_REFUSAL);
});

test('buildHubMcpServer (Claude and Codex clients): no denied tool names, short instructions; a normal agent has them', async () => {
  const iso = await buildHubMcpServer('iso-one', fakeRes(), fakeSdk, {});
  const names = iso.tools.map(t => t.name);
  for (const n of ISOLATED_DENIED_TOOLS) assert.ok(!names.includes(n), `${n} not offered`);
  assert.ok(names.includes('ask_user') && names.includes('recall'), 'its own tools stay');
  assert.ok(!/consult_agent|create_agent|list_agents|shared/.test(iso.instructions), iso.instructions);
  const plain = await buildHubMcpServer('plain-one', fakeRes(), fakeSdk, {});
  const pnames = plain.tools.map(t => t.name);
  for (const n of ['consult_agent', 'list_agents', 'read_shared_memory', 'create_agent', 'figure_lookup', 'figure_record']) assert.ok(pnames.includes(n), `${n} offered to a normal agent`);
  assert.ok(isDeniedTool('mcp__agent-hub__consult_agent'));
});

// ── Reach, both ways ─────────────────────────────────────────────────────
test('peersOf: an isolated caller has nobody, nobody has the isolated agent', () => {
  const opts = { adminIds: ADMINS };
  assert.deepStrictEqual(access.peersOf('iso-one', AGENTS, opts), []);
  assert.deepStrictEqual(access.peersOf('plain-one', AGENTS, opts).map(a => a.name).sort(), ['plain-one', 'plain-two']);
  const viaWorker = access.peersOf('tw-1', AGENTS, { adminIds: ADMINS, resolveVirtual: (n) => (n === 'tw-1' ? { parent: 'iso-one' } : null) });
  assert.deepStrictEqual(viaWorker, [], 'a worker of an isolated agent has nobody either');
  assert.strictEqual(access.sameOwner('plain-one', 'iso-one', AGENTS, opts), false);
});

test('consultAllowed: refused when either side is isolated, before the early returns', async () => {
  const consultAllowed = sdkChat.__consult && sdkChat.__consult.consultAllowed;
  assert.strictEqual(typeof consultAllowed, 'function', 'consultAllowed exported on __consult');
  assert.strictEqual(await consultAllowed('plain-one', 'plain-two'), true);
  assert.strictEqual(await consultAllowed('plain-one', 'iso-one'), false, 'to an isolated target');
  assert.strictEqual(await consultAllowed('iso-one', 'plain-two'), false, 'from an isolated caller');
  assert.strictEqual(await consultAllowed(null, 'iso-one'), false, 'no coordinator, isolated target (was an early true)');
  assert.strictEqual(await consultAllowed('iso-one', 'no-such-agent'), false, 'isolated caller, unknown target (was an early true)');
  assert.strictEqual(await consultAllowed('plain-one', 'no-such-agent'), true, 'unknown target of a normal caller stays as before');
  assert.strictEqual(await consultAllowed(null, 'plain-two'), true);
});

test('decideTurnStart: no turn starts to or from an isolated agent (a lead too), its own turn stands', async () => {
  const p = (from, to) => decideTurnStart({ from, to, agents: AGENTS, adminIds: ADMINS, resolveVirtual: () => null, isLead: (n) => n === 'plain-one', consultAllowed: async () => true, consultedBy: to });
  assert.strictEqual((await p('plain-one', 'plain-two')).ok, true);
  assert.strictEqual((await p('plain-one', 'iso-one')).ok, false, 'a lead may not start it');
  assert.strictEqual((await p('iso-one', 'plain-two')).ok, false, 'it starts nobody');
  assert.strictEqual((await p('iso-one', 'iso-one')).ok, true, 'its own turn');
  const mayStart = sdkChat.__consult.mayStartTurnFor;
  assert.strictEqual((await mayStart('plain-one', 'iso-one')).ok, false);
  assert.strictEqual((await mayStart('plain-one', 'plain-two')).ok, true);
});

test('describeAgents and buildRoster never list an isolated agent to others, and list nobody to it', async () => {
  const describe = sdkChat.__consult.describeAgents;
  const text = await describe('plain-one');
  assert.ok(text.includes('plain-two') && !text.includes('iso-one'), text);
  assert.ok(!/plain-/.test(await describe('iso-one')), 'an isolated caller sees no agents');
  const roster = workerPolicy.buildRoster(AGENTS, { selfName: 'plain-one' });
  assert.deepStrictEqual(roster.map(r => r.name), ['plain-two']);
  assert.deepStrictEqual(workerPolicy.buildRoster(AGENTS, { selfName: 'plain-two' }).map(r => r.name), []);
});

test('standInFor never runs for an isolated target; consultViaHub refuses it', async () => {
  const r = await sdkChat.__consult.standInFor('iso-one', 'do it', null, 'plain-one');
  assert.ok(r.includes(ISOLATED_REFUSAL), r);
  const c = await sdkChat.__consult.consultViaHub('iso-one', 'hello', 'w1', null, 'plain-one', { temporal: true });
  assert.ok(c.includes(ISOLATED_REFUSAL), c);
  const d = await sdkChat.__consult.consultViaHub('plain-two', 'hello', 'w2', null, 'iso-one', { temporal: true });
  assert.ok(d.includes(ISOLATED_REFUSAL), d);
});

// ── Prompt ───────────────────────────────────────────────────────────────
test('prompt: an isolated agent gets one line instead of the delegation policy; the others keep it', () => {
  const roster = workerPolicy.buildRoster(AGENTS, { selfName: 'plain-one' });
  for (const text of [workerPolicy.platformPolicyText(roster, { isolated: true }), workerPolicy.policyText('fallback', roster, { isolated: true }), workerPolicy.policyText('allow', roster, { isolated: true })]) {
    assert.ok(text.includes(workerPolicy.ISOLATED_PROMPT_LINE));
    assert.strictEqual(workerPolicy.ISOLATED_PROMPT_LINE, 'You are kept to yourself: you can use the internet and your own files, but you cannot reach other agents or the shared memory.');
    assert.ok(!/DELEGATION POLICY|consult_agent|spawn_workers/.test(text), text);
  }
  assert.match(workerPolicy.platformPolicyText(roster), /DELEGATION POLICY/);
  assert.match(workerPolicy.policyText('fallback', roster), /DELEGATION POLICY/);
});

test('prompt: no team, ask-lead, work-practices or hub-brief text for an isolated agent', async () => {
  assert.strictEqual(await workPracticesTextFor('iso-one'), '');
  assert.strictEqual(await sdkChat.__consult.teamGuidanceTextFor('iso-one'), '');
  assert.strictEqual(await sdkChat.__consult.askLeadTextFor('iso-one'), '');
  assert.strictEqual(await sdkChat.__consult.hubBriefTextFor('iso-one'), '');
});

test('prompt: no Shared Memory Pool section for an isolated agent (memory-db and the agent context)', async () => {
  const memoryDb = L('memory-db');
  memoryDb.writeSharedMemory ? memoryDb.writeSharedMemory('topic-x', 'a shared note that is long enough to be shown in the pool section of a prompt', 'plain-one', null) : null;
  const withPool = memoryDb.getMemoryContext('plain-two', 32768, { sharedPool: null });
  const without = memoryDb.getMemoryContext('plain-two', 32768, { sharedPool: null, noShared: true });
  assert.ok(!/# Shared Memory Pool/.test(without));
  if (memoryDb.writeSharedMemory) assert.match(withPool, /# Shared Memory Pool/);
  const agents = L('agents');
  const ctx = await agents.loadAgentContext('iso-one', 'hub', {});
  assert.ok(!/# Shared Memory Pool/.test(ctx));
});

// ── Web ──────────────────────────────────────────────────────────────────
test('WebFetch: an isolated agent gets the same private-address rule as any agent; the hub ports stay blocked', () => {
  const wf = L('web-fetch');
  for (const allowPrivate of ['none', 'all', 'admin']) {
    const f = wf.createWebFetch({ getSetting: (k) => (k === 'webFetch' ? { allowPrivate } : undefined) });
    assert.strictEqual(f.allowPrivateFor({ name: 'iso-one', isolated: true }), f.allowPrivateFor({ name: 'iso-one' }), allowPrivate);
  }
  process.env.PORT = '38417';
  assert.ok(wf.defaultBlockedPorts().has(38417), "the hub's own port is always refused");
});

test('the messaging channel tools are never offered to an agent kept to itself', () => {
  const iso = require('../lib/isolation');
  for (const t of ['comms_channels', 'comms_send']) { assert.ok(iso.ISOLATED_DENIED_TOOLS.includes(t), t); assert.ok(iso.isDeniedTool('mcp__agent-hub__' + t), t); }
});

// ── Verified figures (figure_lookup / figure_record) ─────────────────────────
test('figures: an agent kept to itself neither reads nor writes the shared table; a normal agent does both', async () => {
  const agentsLib = L('agents');
  const vf = L('verified-figures');
  const temporalWorkers = L('temporal-workers');

  // The table lives in a temporary folder; the page reader can only throw, so no request can leave.
  const dir = fs.mkdtempSync(path.join(ISO.data, 'figures-'));
  const file = path.join(dir, 'verified-figures.json');
  process.env.VERIFIED_FIGURES_FILE = file;
  const agentsFile = path.join(ISO.data, 'agents.json');
  const readAgents = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const setIsoFlag = (on) => {
    const list = readAgents();
    for (const a of list) if (a.name === 'iso-one') { if (on) a.isolated = true; else delete a.isolated; }
    fs.writeFileSync(agentsFile, JSON.stringify(list, null, 2));
    agentsLib.getAgentsSync(true);   // reload: the ~10 s cache must not hold the old record
  };
  const today = new Date().toISOString().slice(0, 10);
  const args = { key: 'test-limit', value: 100, unit: 'USD', year: '2026', jurisdiction: 'federal', source: 'https://www.irs.gov/x', checkedOn: today };

  vf.setFetchPageForTest(async () => { throw new Error('no page in tests'); });
  try {
    // The normal agent is admin-side (no owner): the tools are offered only to one.
    const rec = agentsLib.getAgentsSync(true).find(a => a.name === 'plain-one');
    assert.ok(rec && !rec.owner, 'plain-one is admin-side (no owner)');

    // 1. A normal agent records through its real figure_record handler and reads the figure back with figure_lookup.
    const plainTools = await buildAllTools('plain-one', fakeRes());
    const plainRec = plainTools.openaiTools.map(t => t.function.name).includes('figure_record')
      ? plainTools.handlers.get('figure_record') : null;
    const plainLook = plainTools.openaiTools.map(t => t.function.name).includes('figure_lookup')
      ? plainTools.handlers.get('figure_lookup') : null;
    assert.ok(plainRec && plainLook, 'both figure tools are offered to the normal agent');
    const added = String(await plainRec(args));
    assert.ok(added.startsWith('Added test-limit | 2026 | federal: 100 USD.'), added);
    const back = String(await plainLook({ key: 'test-limit' }));
    assert.ok(back.includes('test-limit'), back);
    assert.ok(fs.existsSync(file), 'the figure was written to the shared table');

    // 2. The isolated agent: in buildAllTools the denied handlers answer with ISOLATED_REFUSAL for both names,
    // the answers do not contain 'test-limit', and the file's bytes are unchanged.
    const bytesBefore = fs.readFileSync(file);
    const isoTools = await buildAllTools('iso-one', fakeRes());
    const isoNames = isoTools.openaiTools.map(t => t.function.name);
    assert.ok(!isoNames.includes('figure_lookup') && !isoNames.includes('figure_record'), 'not offered to an agent kept to itself');
    for (const n of ['figure_lookup', 'figure_record']) {
      const answer = await isoTools.handlers.get(n)(args);
      assert.ok(String(answer).includes(ISOLATED_REFUSAL), `${n}: ${answer}`);
      assert.ok(!String(answer).includes('test-limit'), `${n} leaked the shared table`);
    }
    assert.deepStrictEqual(fs.readFileSync(file), bytesBefore, 'the table was not touched');

    // 3. Switch the flag off (as a record change would: write agents.json, reload): both tools are offered and work.
    setIsoFlag(false);
    const off = await buildAllTools('iso-one', fakeRes());
    const offNames = off.openaiTools.map(t => t.function.name);
    assert.ok(offNames.includes('figure_lookup') && offNames.includes('figure_record'), 'offered again once the switch is off');
    assert.ok(String(await off.handlers.get('figure_lookup')({ key: 'test-limit' })).includes('test-limit'), 'the normal agent reads the figure');

    // 4. Switch it back on; a figure_record handler taken BEFORE the switch still refuses and writes nothing.
    const beforeSwitch = (await buildAllTools('iso-one', fakeRes())).handlers.get('figure_record');   // taken while the switch is OFF
    setIsoFlag(true);
    const late = String(await beforeSwitch({ ...args, key: 'other', value: 200 }));
    assert.ok(late.includes(ISOLATED_REFUSAL), late);
    assert.ok(!late.includes('Added'), 'the handler built before the switch refuses now');
    assert.deepStrictEqual(fs.readFileSync(file), bytesBefore, 'the switch-on call wrote nothing');

    // 4b. The switch is turned on while the page is being read: nothing is written, whether the page then arrives or fails.
    for (const outcome of ['arrives', 'fails']) {
      setIsoFlag(false);
      const handler = (await buildAllTools('iso-one', fakeRes())).handlers.get('figure_record');
      let release, asked;
      const started = new Promise((r) => { asked = r; });
      vf.setFetchPageForTest(() => { asked(); return new Promise((res, rej) => { release = () => (outcome === 'arrives'
        ? res({ markdown: 'The yearly limit is $200 for everyone.', finalUrl: args.source, via: 'fetch' }) : rej(new Error('HTTP 503'))); }); });
      const pending = handler({ ...args, key: 'late-' + outcome, value: 200, quote: 'The yearly limit is $200' });
      await started; setIsoFlag(true); release();
      const answer = String(await pending);
      assert.ok(answer.includes(ISOLATED_REFUSAL), `${outcome}: ${answer}`);
      assert.deepStrictEqual(fs.readFileSync(file), bytesBefore, `${outcome}: nothing written`);
    }
    vf.setFetchPageForTest(async () => { throw new Error('no page in tests'); });

    // 5. A temporary worker of the isolated agent counts as its parent: same refusal and no writes.
    const worker = temporalWorkers.createVirtual({ parent: 'iso-one', model: 'claude-sdk/claude-sonnet-5-5' });
    try {
      const w = await buildAllTools(worker.id, fakeRes());
      const wNames = w.openaiTools.map(t => t.function.name);
      assert.ok(!wNames.includes('figure_lookup') && !wNames.includes('figure_record'), 'not offered to the worker of an agent kept to itself');
      for (const n of ['figure_lookup', 'figure_record']) {
        const answer = await w.handlers.get(n)(args);
        assert.ok(String(answer).includes(ISOLATED_REFUSAL), `${n}: ${answer}`);
        assert.ok(!String(answer).includes('test-limit'), `${n} leaked the shared table`);
      }
      assert.deepStrictEqual(fs.readFileSync(file), bytesBefore, 'the worker wrote nothing');
    } finally { temporalWorkers.releaseVirtual(worker.id); }
  } finally {
    vf.setFetchPageForTest(null);
    delete process.env.VERIFIED_FIGURES_FILE;
    setIsoFlag(true);   // leave the agents file as the other tests expect: iso-one isolated
  }
});
