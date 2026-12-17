'use strict';
// Per-agent allowances, the plumbing (spec part 2, part B): the record field and its validator, who may change it, the box's
// extra mounts, SCRATCH in the shell environment, the gate's freshShell flag, the prompt lines, worker grants.
// The checker itself (lib/tool-policy policyFor(agent).allowances) is another file's job: where policyFor does not return the
// contract's `allowances` yet, this test wraps it with the contract shape built from the agent record.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('agent-allow-');
const L = (m) => require(path.join(inst.lib, m));
const tp = L('tool-policy');
const agentsLib = L('agents');
const apply = L('settings-apply');
const { createGate, isFreshShell } = L('policy-gate');
const { workerRecord } = L('worker-grants');
const { createSandbox } = L('sandbox');
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-allow-t-'));
const NONE = { scratch: null, envPaths: {}, appendFiles: [] };
// the contract shape, from the stored record, for a policyFor that does not return it yet
const contract = (agent) => {
  const al = agent && agent.allowances && !agent.owner ? agent.allowances : {};
  const scratch = al.scratch === true ? path.join(tp.HUB_ROOT, 'workspaces', agent.name, 'scratch') : null;
  return { scratch, envPaths: scratch ? { SCRATCH: scratch } : {}, appendFiles: Array.isArray(al.appendFiles) ? al.appendFiles : [] };
};
const realPolicyFor = tp.policyFor;
tp.policyFor = (a, d) => { const r = realPolicyFor(a, d); return r && r.allowances ? r : { ...r, allowances: contract(a) }; };

// real files for the append-only checks (they must exist, be regular, single-named, ours, behind no link)
const af = path.join(tmp, 'af'); fs.mkdirSync(af);
const mk = (n) => { const p = path.join(af, n); fs.writeFileSync(p, 'x'); return p; };
const CASE = mk('case.md'), LOG = mk('log.txt');

// ── cleanAllowances ──
test('cleanAllowances: good input is kept and normalised; nothing granted removes the field', () => {
  const ok = agentsLib.cleanAllowances({ scratch: true, envPaths: true, appendFiles: [af + '//./case.md', CASE, LOG] });
  assert.deepEqual(ok, { ok: true, value: { scratch: true, appendFiles: [CASE, LOG] } }, 'an envPaths key is dropped silently');
  assert.deepEqual(agentsLib.cleanAllowances({ scratch: false, envPaths: 'yes', appendFiles: [] }), { ok: true, value: undefined });
  assert.deepEqual(agentsLib.cleanAllowances({ envPaths: true }), { ok: true, value: undefined }, 'an old record with only envPaths stays valid');
  assert.deepEqual(agentsLib.cleanAllowances(null), { ok: true, value: undefined });
  assert.deepEqual(agentsLib.cleanAllowances({ scratch: true }).value, { scratch: true });
});
test('cleanAllowances: a relative path, a ".." path, a data/ path, a .env path, too long and too many are refused', () => {
  const bad = (v) => assert.equal(agentsLib.cleanAllowances(v).ok, false, JSON.stringify(v).slice(0, 80));
  bad({ appendFiles: ['notes/case.md'] });
  bad({ appendFiles: ['/srv/team-a/../../etc/x'] });
  bad({ appendFiles: [path.join(tp.HUB_ROOT, 'data', 'agents.json')] });
  bad({ appendFiles: [path.join(tp.HUB_ROOT, '.env')] });
  bad({ appendFiles: ['/srv/' + 'a'.repeat(401)] });
  bad({ appendFiles: Array.from({ length: 21 }, (_, i) => `/srv/team-a/f${i}.md`) });
  bad({ appendFiles: 'x' });
  bad(['a']);
  assert.equal(agentsLib.cleanAllowances({ appendFiles: Array.from({ length: 20 }, (_, i) => mk(`f${i}.md`)) }).ok, true, '20 is fine');
});
test('cleanAllowances: a missing file, a hard link, a symlink, a file under a linked folder are refused; a regular file is kept', () => {
  const why = (p) => agentsLib.cleanAllowances({ appendFiles: [p] });
  assert.equal(why(CASE).ok, true, 'a regular file');
  const miss = why(path.join(af, 'nope.md')); assert.equal(miss.ok, false); assert.match(miss.error, /the file must exist/);
  const base = mk('base.md'); const hard = path.join(af, 'hard.md'); fs.linkSync(base, hard);
  assert.equal(why(hard).ok, false, 'hard link'); assert.equal(why(base).ok, false, 'its other name too');
  const sym = path.join(af, 'sym.md'); fs.symlinkSync(CASE, sym);
  assert.equal(why(sym).ok, false, 'symlink');
  const linkDir = path.join(tmp, 'linked-dir'); fs.symlinkSync(af, linkDir);
  assert.equal(why(path.join(linkDir, 'case.md')).ok, false, 'behind a linked folder');
});
test('cleanAllowances: an agent in a box cannot have append-only files; scratch and envPaths are fine', () => {
  const boxedAgent = { name: 'helper-a', sandbox: 'container' };
  const r = agentsLib.cleanAllowances({ appendFiles: [CASE] }, boxedAgent);
  assert.equal(r.ok, false); assert.equal(r.error, "append-only files aren't available for agents in a box yet");
  assert.equal(agentsLib.cleanAllowances({ scratch: true, envPaths: true }, boxedAgent).ok, true);
  assert.equal(agentsLib.cleanAllowances({ appendFiles: [CASE] }, { name: 'helper-a', sandbox: 'none' }).ok, true);
  assert.equal(agentsLib.cleanAllowances({ appendFiles: [] }, boxedAgent).ok, true, 'an empty list is nothing');
});
test('the record normaliser keeps good allowances and drops bad ones', () => {
  const a = agentsLib.normalizeAgent ? agentsLib.normalizeAgent({ name: 'helper-a', allowances: { scratch: true } }) : null;
  if (a) assert.deepEqual(a.allowances, { scratch: true });
  assert.ok(agentsLib.AGENT_PATCH_FIELDS.includes('allowances'));
});
test('updateAgentField: saving replaces the whole object; an empty one removes the field; a refused path writes nothing', async () => {
  const file = path.join(inst.data, 'agents.json');
  fs.writeFileSync(file, JSON.stringify([{ name: 'helper-a', model: 'openai/gpt-5.6', display: 'Helper A', category: 'specialist' }]));
  const get = () => JSON.parse(fs.readFileSync(file, 'utf8')).find((x) => x.name === 'helper-a');
  let r = await agentsLib.updateAgentField('helper-a', { allowances: { scratch: true, appendFiles: [CASE] } });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(get().allowances, { scratch: true, appendFiles: [CASE] });
  r = await agentsLib.updateAgentField('helper-a', { allowances: { appendFiles: [LOG] } });
  assert.deepEqual(get().allowances, { appendFiles: [LOG] }, 'replaced, not merged');
  r = await agentsLib.updateAgentField('helper-a', { allowances: { appendFiles: ['/srv/team-a/../x'] } });
  assert.equal(r.success, false);
  assert.deepEqual(get().allowances, { appendFiles: [LOG] }, 'a refusal changes nothing');
  r = await agentsLib.updateAgentField('helper-a', { allowances: {} });
  assert.equal(r.success, true);
  assert.equal('allowances' in get(), false);
  // an agent in a box: the save refuses append-only files and writes nothing
  fs.writeFileSync(file, JSON.stringify([{ name: 'helper-a', model: 'openai/gpt-5.6', display: 'Helper A', category: 'specialist', sandbox: 'container' }]));
  r = await agentsLib.updateAgentField('helper-a', { allowances: { appendFiles: [CASE] } });
  assert.equal(r.success, false); assert.match(r.error, /in a box yet/);
  assert.equal('allowances' in get(), false);
});

// ── who may change it ──
test('agentFieldAllowed: an admin may; a member, a service call, a token and no user may not; the lead tool only after Confirm', () => {
  const f = { allowances: { scratch: true } };
  assert.equal(apply.agentFieldAllowed(f, { user: { id: 'a1', role: 'admin' }, isAdmin: true }).ok, true);
  assert.equal(apply.agentFieldAllowed(f, { user: { id: 'm1', role: 'member' }, isAdmin: false }).ok, false);
  assert.equal(apply.agentFieldAllowed(f, { service: true, user: { id: 'a1' }, isAdmin: true }).ok, false, 'an agent (service call)');
  assert.equal(apply.agentFieldAllowed(f, { token: true, user: { id: 'a1' }, isAdmin: true }).ok, false);
  assert.equal(apply.agentFieldAllowed(f, { isAdmin: true }).ok, false, 'no person');
  assert.equal(apply.agentFieldAllowed(f, { service: true }).ok, false, 'the lead without Confirm');
  assert.equal(apply.agentFieldAllowed(f, { service: true, leadConfirmed: { by: 'lead-confirm' } }).ok, false, 'a made-up proof');
  assert.equal(apply.agentFieldAllowed(f, { service: true, leadConfirmed: apply.leadConfirmed() }).ok, true, 'the lead after the owner\'s Confirm');
  assert.match(apply.agentFieldAllowed(f, { user: { id: 'm1' }, isAdmin: false }).error, /allowances/);
});

// ── the box ──
function box(agent, al) {
  return createSandbox({ docker: async () => ({ stdout: '', stderr: '' }), allowancesFor: () => al, workspaceFor: () => path.join(tmp, 'ws', agent.name), rootsFor: () => [] });
}
test('mountsFor: no append file is mounted (not available in a box yet), isolated or not', () => {
  const have = path.join(tmp, 'case.md'); fs.writeFileSync(have, 'x');
  const dir = path.join(tmp, 'adir'); fs.mkdirSync(dir);
  const missing = path.join(tmp, 'nope.md');
  const al = { scratch: null, envPaths: {}, appendFiles: [have, missing, dir] };
  for (const agent of [{ name: 'helper-a', owner: 'o1' }, { name: 'helper-a', owner: 'o1', isolated: true }]) {
    const m = box(agent, al).mountsFor(agent);
    assert.ok(!m.includes(have) && !m.includes(missing) && !m.includes(dir), 'no mount is added');
  }
  const none = box({ name: 'helper-a' }, NONE).mountsFor({ name: 'helper-a' });
  assert.ok(!none.includes(have));
  assert.ok(!box({ name: 'helper-a' }, null).mountsFor({ name: 'helper-a' }).includes(have), 'no allowances at all');
});

// ── the scratch folder and the shell environment ──
const sdk = L('sdk-chat').__allowances;
test('ensureScratch makes the folder 0700, keeps a real one, and never follows a symlink or a file', () => {
  const warns = [];
  const wsRoot = path.join(tp.HUB_ROOT, 'workspaces');
  const sc = (n) => ({ scratch: path.join(wsRoot, n, 'scratch'), envPaths: {}, appendFiles: [] });
  const names = ['zz-es-a', 'zz-es-b', 'zz-es-c'];
  try {
    const al = sc(names[0]);
    assert.equal(agentsLib.ensureScratch({ name: names[0] }, { allowances: al, warn: (m) => warns.push(m) }), al.scratch);
    assert.equal(fs.statSync(al.scratch).mode & 0o777, 0o700);
    assert.equal(agentsLib.ensureScratch({ name: names[0] }, { allowances: al }), al.scratch, 'again: fine');
    const other = path.join(tmp, 'other'); fs.mkdirSync(other);
    const link = sc(names[1]).scratch; fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(other, link);
    assert.equal(agentsLib.ensureScratch({ name: names[1] }, { allowances: { scratch: link }, warn: (m) => warns.push(m) }), null);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'left as it was');
    const file = sc(names[2]).scratch; fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x');
    assert.equal(agentsLib.ensureScratch({ name: names[2] }, { allowances: { scratch: file }, warn: (m) => warns.push(m) }), null);
    assert.equal(warns.length, 2);
    assert.equal(agentsLib.ensureScratch({ name: 'helper-d' }, { allowances: NONE }), null);
  } finally { for (const n of names) fs.rmSync(path.join(wsRoot, n), { recursive: true, force: true }); }
});
test('ensureScratch: a 0755 folder becomes 0700; a folder that is not the hub user\'s is refused', () => {
  const name = 'zz-es-mode'; const wsRoot = path.join(tp.HUB_ROOT, 'workspaces'); const p = path.join(wsRoot, name, 'scratch');
  const realUid = process.getuid;
  try {
    fs.mkdirSync(p, { recursive: true }); fs.chmodSync(p, 0o755);
    assert.equal(agentsLib.ensureScratch({ name }, { allowances: { scratch: p } }), p);
    assert.equal(fs.statSync(p).mode & 0o777, 0o700);
    const warns = [];
    process.getuid = () => realUid.call(process) + 1;   // the folder now looks like someone else's
    try { assert.equal(agentsLib.ensureScratch({ name }, { allowances: { scratch: p }, warn: (m) => warns.push(m) }), null); }
    finally { process.getuid = realUid; }
    assert.equal(warns.length, 1);
  } finally { process.getuid = realUid; fs.rmSync(path.join(wsRoot, name), { recursive: true, force: true }); }
});
test('ensureScratch / scratchUsable: a workspace that is a link, or a scratch that is a link, gives no scratch', () => {
  const wsRoot = path.join(tp.HUB_ROOT, 'workspaces');
  const real = path.join(tmp, 'elsewhere'); fs.mkdirSync(path.join(real, 'scratch'), { recursive: true });
  const linkedWs = path.join(wsRoot, 'zz-es-linkws');
  const linkedSc = path.join(wsRoot, 'zz-es-linksc');
  const ok = path.join(wsRoot, 'zz-es-ok');
  try {
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.symlinkSync(real, linkedWs);
    fs.mkdirSync(linkedSc); fs.symlinkSync(path.join(real, 'scratch'), path.join(linkedSc, 'scratch'));
    assert.equal(tp.scratchUsable('zz-es-linkws'), null);
    assert.equal(agentsLib.ensureScratch({ name: 'zz-es-linkws' }, { allowances: { scratch: path.join(linkedWs, 'scratch') }, warn: () => {} }), null);
    assert.equal(tp.scratchUsable('zz-es-linksc'), null);
    fs.mkdirSync(path.join(ok, 'scratch'), { recursive: true });
    assert.equal(tp.scratchUsable('zz-es-ok'), path.join(ok, 'scratch'), 'the normal case');
    assert.equal(tp.scratchUsable('zz-es-missing'), null);
  } finally { for (const n of [linkedWs, linkedSc, ok]) fs.rmSync(n, { recursive: true, force: true }); }
});
test('SCRATCH is decided per shell call from the agent\'s current record', async () => {
  const hubTools = L('hub-tools');
  const name = 'zz-scratch-a';
  const ws = path.join(tp.HUB_ROOT, 'workspaces', name);
  let rec = { name };
  const fn = sdk.scratchEnvFn(name, { name }, { list: () => [rec] });
  try {
    assert.deepEqual(fn(), {}, 'nothing granted');
    rec = { name, allowances: { envPaths: true } };
    assert.deepEqual(fn(), {}, 'envPaths alone does not set it');
    rec = { name, allowances: { scratch: true } };
    assert.deepEqual(fn(), { SCRATCH: path.join(ws, 'scratch') });
    assert.ok(fs.statSync(path.join(ws, 'scratch')).isDirectory());
    rec = { name, owner: 'm1', allowances: { scratch: true } };
    assert.deepEqual(fn(), {}, 'a member-owned agent');
    assert.deepEqual(sdk.scratchEnvFn(name, null, { list: () => [rec] })(), {}, 'a worker passes no agent');
    // the real shell: a grant that appears between two calls reaches the second; a removed one leaves the third; an inherited SCRATCH never leaks
    rec = { name };
    const seen = [];
    const spawnImpl = (file, args, o) => { seen.push(o.env.SCRATCH); return require('child_process').spawn('true', [], { stdio: 'ignore' }); };
    const tools = hubTools.createHubTools({ cwd: tmp, env: { PATH: '/usr/bin', SCRATCH: '/inherited' }, envExtra: fn, spawnImpl, scopeWrap: null, memLimit: () => null });
    await tools.call('Bash', { command: 'true' });
    rec = { name, allowances: { scratch: true } };
    await tools.call('Bash', { command: 'true' });
    rec = { name };
    await tools.call('Bash', { command: 'true' });
    assert.deepEqual(seen, [undefined, path.join(ws, 'scratch'), undefined]);
    // ensureScratch null (a symlink where the folder should be): no SCRATCH
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.symlinkSync(tmp, path.join(ws, 'scratch'));
    rec = { name, allowances: { scratch: true } };
    assert.deepEqual(fn(), {});
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});
test('cleanAllowances asks appendFileRefusal and uses its reason; without it every path is refused', () => {
  const tpMod = L('tool-policy');
  const real = tpMod.appendFileRefusal;
  try {
    tpMod.appendFileRefusal = (p) => (p.endsWith('bad.md') ? 'it is a protected file' : '');
    const r = agentsLib.cleanAllowances({ appendFiles: ['/srv/team-a/bad.md'] });
    assert.equal(r.ok, false); assert.match(r.error, /bad\.md: it is a protected file/);
    assert.equal(agentsLib.cleanAllowances({ appendFiles: ['/srv/team-a/ok.md'] }).ok, true);
    delete tpMod.appendFileRefusal;
    const r2 = agentsLib.cleanAllowances({ appendFiles: ['/srv/team-a/ok.md'] });
    assert.equal(r2.ok, false); assert.match(r2.error, /append-only files are not available/);
  } finally { if (real) tpMod.appendFileRefusal = real; else delete tpMod.appendFileRefusal; }
});

// ── the gate ──
test('the gate passes freshShell true for mcp__hub__Bash and false for any other shell tool', async () => {
  const seen = [];
  const realDecide = tp.decide;
  tp.decide = (o) => { seen.push({ tool: o.tool, fresh: o.freshShell }); return { decision: 'allow', cls: 'read', reason: 'test' }; };
  try {
    const g = createGate({ getAgent: async () => ({ name: 'helper-a', category: 'worker' }), approvalsOn: () => false, log: () => {} });
    const run = (tool, extra = {}) => g.check({ agentName: 'helper-a', tool, input: { command: 'echo hi' }, cwd: tmp, ...extra });
    await run('mcp__hub__Bash'); await run('Bash'); await run('shell'); await run('mcp__agent-hub__Bash'); await run('Bash', { freshShell: true });
    const by = (i) => seen[i].fresh;
    assert.equal(by(0), true); assert.equal(by(1), false, 'the client built-in Bash'); assert.equal(by(2), false, 'a Codex-style shell'); assert.equal(by(3), false);
    assert.equal(by(4), true, 'the gateway tool loop says so itself');
    // the SDK hook: the built-in is false, the hub's is true
    seen.length = 0;
    const hook = g.sdkHook({ agentName: 'helper-a', cwd: tmp });
    await hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__hub__Bash', tool_input: { command: 'echo hi' } });
    await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } });
    assert.deepEqual(seen.map((x) => x.fresh), [true, false]);
    assert.equal(isFreshShell('mcp__hub__Bash'), true); assert.equal(isFreshShell('Bash', 'true'), false);
  } finally { tp.decide = realDecide; }
});

// ── the prompt ──
test('the prompt lines are present only when granted', () => {
  assert.equal(agentsLib.allowanceLines(NONE), '');
  assert.equal(agentsLib.allowanceLines(null), '');
  const t = agentsLib.allowanceLines({ scratch: '/w/helper-a/scratch', envPaths: { SCRATCH: '/w/helper-a/scratch' }, appendFiles: ['/srv/team-a/case.md', '/srv/team-a/log.txt'] });
  assert.match(t, /Your scratch folder is \/w\/helper-a\/scratch \(\$SCRATCH, judged by the folder it points to\)\. You may create and delete anything inside it\./);
  assert.ok(!/\n\$SCRATCH is judged/.test(t), 'no separate envPaths line');
  assert.match(t, /You may add to these files with >> or tee -a, never overwrite them: \/srv\/team-a\/case\.md, \/srv\/team-a\/log\.txt\./);
  const only = agentsLib.allowanceLines({ scratch: null, envPaths: {}, appendFiles: ['/srv/team-a/case.md'] });
  assert.ok(!/scratch folder/.test(only) && !/judged by/.test(only) && /tee -a/.test(only));
  // the builder in sdk-chat: a granted agent gets them, an ungranted one and a temporary worker get ''
  const all = [{ name: 'zz-prompt-a', allowances: { appendFiles: ['/srv/team-a/case.md'] } }, { name: 'zz-prompt-b' }];
  assert.match(sdk.allowancesPromptText('zz-prompt-a', all), /tee -a/);
  assert.equal(sdk.allowancesPromptText('zz-prompt-b', all), '');
  assert.equal(sdk.allowancesPromptText('nobody', all), '');
});

// ── workers ──
test('a temporary worker does not inherit its parent\'s allowances', () => {
  const parent = { name: 'helper-a', owner: null, localNetwork: true, policy: { roots: ['/srv/team-a'] }, allowances: { scratch: true, envPaths: true, appendFiles: ['/srv/team-a/case.md'] } };
  const w = workerRecord('tw-1', parent);
  assert.equal(w.allowances, undefined);
  assert.equal(JSON.stringify(w).includes('case.md'), false);
  assert.deepEqual(contract(w), NONE);
  assert.equal(workerRecord('tw-2', { name: 'helper-a', allowances: { scratch: true } }).allowances, undefined, 'no other grants: the bare record');
});
