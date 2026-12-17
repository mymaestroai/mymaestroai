'use strict';
// An agent kept to itself (lib/isolation) schedules, sees and changes only its own tasks, even where the install would count it
// as a lead (no agent flagged lead: every admin-side primary agent is one), and is never a lead itself.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('iso-sched-');
const L = (p) => require(path.join(ISO.lib, p));
const st = L('scheduled-tasks');
const agentsLib = L('agents');

function mk(kept, clock = { t: Date.parse('2026-12-01T12:00:00Z') }, woken = []) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-sched-'));
  const s = new st.ScheduledTasks({
    dataDir, now: () => clock.t, log: () => {}, retryMs: 1000, pollMs: 60000,
    agentExists: async (n) => ['kept', 'other', 'lead-a'].includes(n),
    isAgentActive: () => false,
    isPrivileged: () => true,   // what an install with no flagged lead says of every admin-side primary agent
    isKept: (n) => kept.includes(n),
    notify: async (agent, message, onReply) => { woken.push(agent); if (onReply) onReply('ok'); },
  });
  s.clock = clock; s.woken = woken;
  return s;
}
const WHEN = '2026-12-02T09:00:00Z';

test('a kept agent cannot schedule for another agent, even when it would count as privileged; for itself it can', async () => {
  const s = mk(['kept']);
  await assert.rejects(() => s.create({ requester: 'kept', agent: 'other', when: WHEN, prompt: 'go' }), /kept to itself: it can schedule tasks only for itself/);
  const own = await s.create({ requester: 'kept', agent: 'kept', when: WHEN, prompt: 'my own reminder' });
  assert.ok(own && own.id);
  const byOther = await s.create({ requester: 'lead-a', agent: 'other', when: WHEN, prompt: 'not the kept one' });
  const visible = s.list('kept').map((t) => t.id);
  assert.deepStrictEqual(visible, [own.id], 'it sees only its own tasks');
  assert.ok(s.list('lead-a').map((t) => t.id).includes(byOther.id), 'others are unchanged');
});

test('a kept agent cannot change or cancel a task for another agent, not even one it once made', async () => {
  const s = mk([]);
  const t = await s.create({ requester: 'kept', agent: 'other', when: WHEN, prompt: 'made before it was kept' });
  s.isKept = (n) => n === 'kept';
  assert.ok(!s._visible(s.tasks.get(t.id), 'kept'));
  assert.strictEqual(s._canModify(s.tasks.get(t.id), 'kept'), false);
});

test('an agent kept to itself is never a lead: not flagged, not by the primary-agent fallback, not the legacy name', () => {
  const list = [
    { name: 'maestro', category: 'primary', isolated: true },
    { name: 'helper', category: 'primary' },
  ];
  assert.deepStrictEqual(agentsLib.leadAgentNames(list, new Set()), ['helper']);
  assert.strictEqual(agentsLib.isLeadAgent('maestro', list, new Set()), false);
  assert.strictEqual(agentsLib.isLeadAgent('helper', list, new Set()), true);
  assert.deepStrictEqual(agentsLib.leadAgentNames([{ name: 'a', lead: true, isolated: true }, { name: 'b', category: 'primary' }], new Set()), ['b'], 'a flagged lead kept to itself does not count');
  assert.strictEqual(agentsLib.isLeadAgent('maestro', [{ name: 'maestro', category: 'specialist', isolated: true }], new Set()), false, 'no leads at all: the legacy name is not a lead when kept to itself');
});

test('the setter refuses to keep an implicit lead to itself (no agent flagged lead: an admin-side primary agent is a lead)', async () => {
  const file = path.join(ISO.data, 'agents.json');
  fs.writeFileSync(file, JSON.stringify([{ name: 'helper', category: 'primary', model: 'openai/x' }, { name: 'worker-a', category: 'worker', model: 'openai/x' }]));
  const r = await agentsLib.updateAgentField('helper', { isolated: true });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /lead agent can't be kept to itself/);
  const ok = await agentsLib.updateAgentField('worker-a', { isolated: true });
  assert.ok(ok.success !== false, JSON.stringify(ok));
});

test('wiring: sdk-chat tells the scheduler which agents are kept to themselves', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /isPrivileged: isLeadAgent,\n\s+isKept: \(n\) => \{ try \{ return isIsolated\(/);
});

test('no other agent, a lead included, schedules for a kept agent, or sees or changes its tasks; the owner still can', async () => {
  const s = mk(['kept']);
  await assert.rejects(() => s.create({ requester: 'lead-a', agent: 'kept', when: WHEN, prompt: 'reach it' }), /"kept" is kept to itself: no other agent schedules its turns/);
  const own = await s.create({ requester: 'kept', agent: 'kept', when: WHEN, prompt: 'private reminder' });
  assert.ok(!s.list('lead-a').some((t) => t.id === own.id), 'the lead does not see it');
  assert.strictEqual(s._canModify(s.tasks.get(own.id), 'lead-a'), false, 'nor change it');
  const byOwner = await s.create({ requester: st.OWNER || '@owner', agent: 'kept', when: WHEN, prompt: 'from the owner' });
  assert.ok(byOwner && byOwner.id, 'the owner schedules for it');
});

test('a task made between two agents before one was kept to itself never runs: dropped at its time, nobody woken, either way round', async () => {
  for (const [from, to, keptName] of [['kept', 'other', 'kept'], ['lead-a', 'kept', 'kept']]) {
    const s = mk([]);
    const t = await s.create({ requester: from, agent: to, when: '2026-12-01T12:30:00Z', prompt: 'made earlier' });
    s.isKept = (n) => n === keptName;
    s.clock.t = Date.parse('2026-12-01T12:31:00Z');
    await s.tick();
    assert.deepStrictEqual(s.woken, [], `${from} -> ${to}: nobody woken`);
    const run = s.tasks.get(t.id).runs[0];
    assert.strictEqual(run.status, 'missed');
    assert.match(run.note, /may not reach each other/);
  }
});
