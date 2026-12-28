'use strict';
// How agents were used (lib/team-usage.js): the counts-only summary from a made-up usage ledger (the turns table of lib/ledger,
// ISO timestamps from a fixed now) and the lead-only team_usage tool. Temp folders only; nothing of a real install is opened,
// and no agent or person of a real install appears in these tests.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { makeIsolatedInstall, REAL } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('team-usage-');
const tu = require(path.join(ISO.inst, 'lib', 'team-usage'));

const temps = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'team-usage-t-')); temps.push(d); return d; };
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });

// The turns table as lib/ledger creates it, filled from fixed ISO timestamps (never datetime('now')).
const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const MS = { day: 86400000, hour: 3600000, sec: 1000 };
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const dayOf = (ts) => String(ts).slice(0, 10);
function makeDb(rows) {
  const file = path.join(tempDir(), 'ledger.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, agent TEXT NOT NULL, origin TEXT, model TEXT, provider TEXT, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, cost_source TEXT, duration_ms INTEGER, tools INTEGER, ok INTEGER, tier TEXT, link TEXT, caller_kind TEXT, caller_id TEXT, owner TEXT)`);
  const ins = db.prepare(`INSERT INTO turns (ts, day, agent, origin, model, provider, cost_usd, cost_source, duration_ms, tools, ok, caller_kind, caller_id, owner)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) {
    const ts = r.ago == null ? iso(0) : (typeof r.ago === 'string' ? r.ago : iso(r.ago));
    ins.run(ts, dayOf(ts), r.agent, r.origin || null, r.model || null, r.provider || null,
      r.cost == null ? null : r.cost, r.cost == null ? 'none' : 'estimated', r.duration || null, r.tools || 0,
      r.ok === false ? 0 : 1, r.callerKind || null, r.callerId || null, r.owner || null);
  }
  db.close();
  return file;
}
const deps = (dbPath, over = {}) => ({ dbPath, agents: [], adminIds: new Set(), now: NOW, ...over });

// 1. claude-sdk, codex-cli and local turns per agent; plan money, no money for local; a failure counts as failed.
test('usageSummary: turns, failures, models and money per agent; plan for subscriptions, nothing for local, paid for the API', () => {
  const f = makeDb([
    { agent: 'lead_one', model: 'claude-sdk/claude-opus-5-5', provider: 'claude-sdk', cost: 0.4, origin: 'user', tools: 3 },
    { agent: 'lead_one', model: 'claude-sdk/claude-opus-5-5', provider: 'claude-sdk', cost: 0.35, origin: 'user' },
    { agent: 'lead_one', model: 'codex-cli/gpt-5.2-codex', provider: 'codex-cli', cost: null, origin: 'user', ok: false },   // unpriced failure
    { agent: 'lead_one', model: 'lmstudio/qwen-local', provider: 'lmstudio', cost: null, origin: 'hand_off' },               // local: never money, never unpriced
    { agent: 'scout', model: 'anthropic/claude-haiku-4-5', provider: 'anthropic', cost: 0.8, origin: 'user' },               // paid
  ]);
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents: [
    { name: 'lead_one', category: 'primary', lead: true },
    { name: 'scout', category: 'worker' },
  ], adminIds: new Set() }));
  assert.match(out, /Agent use over the last 7 days \(counts only\)\. "Plan" is what subscription turns would have cost at API prices, not a bill; "paid" was billed per use\./);
  assert.match(out, /- lead_one \(primary\): 4 turns, 1 failed; plan \$0\.75; models: claude-sdk\/claude-opus-5-5 x2, codex-cli\/gpt-5\.2-codex x1, lmstudio\/qwen-local x1; started by: user 3, hand_off 1/);
  assert.match(out, /- scout \(worker\): 1 turn, 0 failed; paid \$0\.80; models: anthropic\/claude-haiku-4-5 x1/);
  assert.doesNotMatch(out, /lmstudio[^;]*\$/, 'a local turn carries no money');
  assert.match(out, /1 turn ha[s] no known price and (is|are) not in the sums\./, 'the unpriced line, singular');
  assert.match(out, /Codex turns that failed are not in the ledger\./, 'the failed codex-cli turn is a plan turn with no cost: the line is added');
});

// 2. Temporary workers under the agent that started them; their names carry the parent's name already shortened.
test('usageSummary: temporary workers grouped under their agent, or on a line of their own; never a tw- name', () => {
  const agents = ['a_bc', 'night-owl', 'research_assistant_for_reports', 'de_f', 'd-ef'].map((name) => ({ name, category: 'worker' }));
  const w = (agent, model, cost, over = {}) => ({ agent, model, provider: 'claude-sdk', cost, origin: 'hand_off', ...over });
  const f = makeDb([
    w('tw-abc-1-ab12', 'claude-sdk/a', 0.1), w('tw-abc-2-cd34', 'claude-sdk/a', 0.1), w('tw-abc-3-ef56', 'claude-sdk/b', 0.1, { ok: false }),
    w('tw-nightowl-1-ab12', 'claude-sdk/c', 0.2),
    w('tw-researchassistan-1-ab12', 'claude-sdk/d', 0.25),
    w('tw-def-1-ab12', 'claude-sdk/e', 0.05),
    w('tw-ghost-1-ab12', 'claude-sdk/g', 0.4),
    w('tw-odd', 'claude-sdk/h', 0.5),
  ]);
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents }));
  const lines = out.split('\n');
  for (const line of [
    '- a_bc (worker): 0 turns, 0 failed; temporary workers: 3 turns, 1 failed, plan $0.30, models: claude-sdk/a x2, claude-sdk/b x1',
    '- night-owl (worker): 0 turns, 0 failed; temporary workers: 1 turn, 0 failed, plan $0.20, models: claude-sdk/c x1',
    '- research_assistant_for_reports (worker): 0 turns, 0 failed; temporary workers: 1 turn, 0 failed, plan $0.25, models: claude-sdk/d x1',
    '- temporary workers of de_f or d-ef: 1 turn, 0 failed; plan $0.05; models: claude-sdk/e x1',
    '- temporary workers of an agent that is gone (ghost): 1 turn, 0 failed; plan $0.40; models: claude-sdk/g x1',
    '- temporary workers, starter unknown: 1 turn, 0 failed; plan $0.50; models: claude-sdk/h x1',
  ]) assert.ok(lines.includes(line), `${line}\n---\n${out}`);
  assert.strictEqual(lines.length, 7, 'the head and one line each: no worker counts as an agent');
  assert.doesNotMatch(out, /tw-/i);
});

// 3. The window: exactly `hours` back, compared as ISO text.
test('readUsage: turns on the calendar day on which the window starts count only from the clock time of now', () => {
  for (const [hours, day, back] of [[168, '2026-12-21', '-7 days'], [24, '2026-12-27', '-1 day']]) {
    const f = makeDb(['12:00:01', '11:59:59', '00:30:00'].map((time) => ({ agent: 'lead_one', model: 'm1', ago: `${day}T${time}.000Z` })));
    const res = tu.readUsage(hours, deps(f));
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.rows[0].turns, 1, `${hours} h: only the turn after 12:00:00`);
    // SQLite's datetime() text has a space where ISO has a "T", so it would have counted all three.
    const db = new Database(f, { readonly: true });
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM turns WHERE ts >= datetime(?, ?)').get(new Date(NOW).toISOString(), back).n, 3);
    db.close();
  }
});

// 4. A missing file, a broken file, a file without the table: the plain message, never "no turns recorded"; readRows null.
test('usageSummary: a missing, broken or table-less ledger is said plainly; readRows gives null', () => {
  const missing = path.join(tempDir(), 'no-such-ledger.db');
  const out1 = tu.usageSummary({}, deps(missing));
  assert.match(out1, /Agent use over the last 7 days: there is no usage ledger on this computer yet, so nothing is counted here\./);
  assert.doesNotMatch(out1, /no turns recorded/);
  const broken = path.join(tempDir(), 'broken.db'); fs.writeFileSync(broken, 'not a database');
  const out2 = tu.usageSummary({}, deps(broken));
  assert.match(out2, /Agent use over the last 7 days: the usage ledger could not be read, so nothing is counted here\. This does not mean the agents were idle\./);
  assert.doesNotMatch(out2, /no turns recorded/);
  const empty = makeDb([]);
  assert.match(tu.usageSummary({}, deps(empty)), /no turns recorded/);
  const noTable = path.join(tempDir(), 'no-table.db');
  const db0 = new Database(noTable); db0.exec('CREATE TABLE other (x INTEGER)'); db0.close();
  const out3 = tu.usageSummary({}, deps(noTable));
  assert.match(out3, /the usage ledger could not be read/);
  assert.doesNotMatch(out3, /no turns recorded/);
  assert.strictEqual(tu.readRows(168, deps(missing)), null);
  assert.strictEqual(tu.readRows(168, deps(broken)), null);
  assert.strictEqual(tu.readRows(168, deps(noTable)), null);
  const db = new Database(empty, { readonly: true });
  assert.ok(Array.isArray(tu.readRows(168, { db, now: NOW })), 'an injected db is read');
  db.close();
  assert.deepStrictEqual(tu.readRows(168, deps(makeDb([
    { agent: 'b', model: 'm1', provider: 'claude-sdk', cost: 0.01 },
    { agent: 'a', model: 'm2', provider: 'claude-sdk', cost: 0.01 }, { agent: 'a', model: 'm2', provider: 'claude-sdk', cost: 0.01 },
    { agent: 'a', model: 'google/img', provider: 'google', cost: 0.02, origin: 'voice' },
  ]))), [
    { agent: 'a', model: 'm2', requests: 2, failed: 0 },
    { agent: 'b', model: 'm1', requests: 1, failed: 0 },
  ], 'readRows: the old shape, biggest first, without the voice rows');
});

test('readRows: one row per agent and model, summed over origins and providers', () => {
  const row = (over) => ({ agent: 'scout', model: 'claude-sdk/a', provider: 'claude-sdk', cost: 0.01, ...over });
  const f = makeDb([row({ origin: 'user' }), row({ origin: 'user', ok: false }), row({ origin: 'schedule' }), row({ origin: 'hand_off', ok: false }), row({ origin: 'hand_off', provider: null })]);
  assert.deepStrictEqual(tu.readRows(168, deps(f)), [{ agent: 'scout', model: 'claude-sdk/a', requests: 5, failed: 2 }]);
});

// 5. schedule turns show their model; a missing origin is "unmarked"; voice and image rows are calls, not turns.
test('usageSummary: schedule turns show their model, a missing origin is unmarked, voice and image rows are calls', () => {
  const f = makeDb([
    { agent: 'scout', model: 'claude-sdk/claude-opus-5-5', provider: 'claude-sdk', cost: 0.5, origin: 'schedule', tools: 2 },
    { agent: 'scout', model: 'claude-sdk/claude-haiku-4-5', provider: 'claude-sdk', cost: 0.01, origin: 'schedule' },
    { agent: 'scout', model: 'claude-sdk/claude-haiku-4-5', provider: 'claude-sdk', cost: 0.01, origin: 'schedule' },
    { agent: 'scout', model: 'anthropic/claude-haiku-4-5', provider: 'anthropic', cost: 0.02 },   // origin null -> unmarked
    { agent: 'scout', model: 'claude-sdk/claude-sonnet-4-6', provider: 'claude-sdk', cost: 0.3, origin: 'voice' },    // a call
    { agent: 'scout', model: 'google/imagen-4', provider: 'google', cost: 0.04, origin: 'image' },  // a call
    { agent: 'scout', model: 'google/imagen-4', provider: 'google', cost: null, origin: 'model-test' },  // a call with no price: not a turn
  ]);
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents: [{ name: 'scout', category: 'worker' }], adminIds: new Set() }));
  assert.match(out, /- scout \(worker\): 4 turns, 0 failed; plan \$0\.82, paid \$0\.06; models: claude-sdk\/claude-haiku-4-5 x2, anthropic\/claude-haiku-4-5 x1, claude-sdk\/claude-opus-5-5 x1; started by: schedule 3 \(claude-sdk\/claude-haiku-4-5 x2, claude-sdk\/claude-opus-5-5 x1\), unmarked 1; also 1 voice call, 1 image call, 1 model-test call/);
  assert.doesNotMatch(out, /no known price/);
  assert.doesNotMatch(out, /google\/imagen-4/, 'a call model is not in models');
  assert.doesNotMatch(out, /claude-sonnet-4-6/, 'a call model is not in models');
});

// 6. 60 agents with long model names: the cap, the dearest with few turns, the busiest free local agent, and the right sums.
test('usageSummary: 60 agents, at most 3000 characters, the dearest and the busiest are kept, "and N more" has the right sums', () => {
  const rows = [];
  const long = (i) => `provider-${i % 7}/${'x'.repeat(40)}-${i}`;
  for (let i = 0; i < 60; i++) {
    const name = `agent_${String(i).padStart(2, '0')}`;
    if (i === 0) { rows.push({ agent: name, model: long(i), provider: 'anthropic', cost: 99.99, origin: 'user' }); continue; }   // dearest, 1 turn
    if (i === 1) { for (let k = 0; k < 300; k++) rows.push({ agent: name, model: 'lmstudio/free-local', provider: 'lmstudio', cost: null, origin: 'user' }); continue; }   // busiest, free
    const provider = i === 2 || i === 3 ? 'anthropic' : 'claude-sdk';   // two quiet agents billed per use
    for (let k = 0; k <= i; k++) rows.push({ agent: name, model: long(i), provider, cost: 0.01 * (k + 1), origin: 'user' });
  }
  rows.push({ agent: 'agent_04', model: long(4), provider: 'codex-cli', cost: null, origin: 'user' });
  const agents = [];
  for (const r of rows) if (!agents.some((a) => a.name === r.agent)) agents.push({ name: r.agent, category: 'worker' });
  const f = makeDb(rows);
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents, adminIds: new Set() }));
  assert.ok(out.length <= 3000, String(out.length));
  assert.match(out, /- agent_00/, 'the dearest agent with few turns is there');
  assert.match(out, /- agent_01/, 'the busiest free local agent is there');
  assert.doesNotMatch(out, /- agent_14:/, 'the quietest are cut');
  const more = /^and (\d+) more: (\d+) turns, plan (\$[\d.]+), paid (\$[\d.]+)$/m.exec(out);
  assert.ok(more, `the "and N more" line is there: ${out.slice(-200)}`);
  // The sums must be right: recompute what the dropped lines carry.
  const kept = out.split('\n').filter((l) => l.startsWith('- agent_')).map((l) => /^- (agent_\d+)/.exec(l)[1]);
  const dropped = agents.map((a) => a.name).filter((n) => !kept.includes(n));
  assert.strictEqual(Number(more[1]), dropped.length, 'the count of dropped lines');
  const droppedRows = rows.filter((r) => dropped.includes(r.agent) && r.origin !== 'voice' && r.origin !== 'image' && r.origin !== 'model-test');
  assert.strictEqual(Number(more[2].replace(/,/g, '')), droppedRows.length, 'the turns of the dropped');
  const droppedPlan = droppedRows.filter((r) => r.provider === 'claude-sdk').reduce((s, r) => s + r.cost, 0);
  assert.strictEqual(more[3], `$${droppedPlan.toFixed(2)}`, 'the plan sum');
  assert.strictEqual(more[4], '$0.16', 'the paid sum: 0.06 of agent_02 and 0.10 of agent_03');
  assert.ok(out.endsWith('\n1 turn has no known price and is not in the sums.\nCodex turns that failed are not in the ledger.'), 'the notes stay complete');
});

test('usageSummary: "and N more" leaves out money that is 0; an empty agent name shows as (unnamed)', () => {
  const rows = [{ agent: '', model: 'lmstudio/free-local', provider: 'lmstudio', origin: 'user' }, { agent: '', model: 'lmstudio/free-local', provider: 'lmstudio', origin: 'user' }];
  for (let i = 0; i < 40; i++) rows.push({ agent: `agent_${String(i).padStart(2, '0')}`, model: `lmstudio/${'x'.repeat(60)}`, provider: 'lmstudio', origin: 'user' });
  const out = tu.usageSummary({ hours: 168 }, deps(makeDb(rows)));
  assert.match(out, /^- \(unnamed\): 2 turns, 0 failed; models: lmstudio\/free-local x2; started by: user 2$/m);
  assert.match(out, /\nand (\d+) more: \1 turns$/);
});

// 7. caller_id, owner and anything else never appear.
test('usageSummary: caller_id, owner and other columns never appear', () => {
  const f = makeDb([
    { agent: 'lead_one', model: 'claude-sdk/a', provider: 'claude-sdk', cost: 0.1, origin: 'user', callerKind: 'person', callerId: 'SECRET-CALLER-9', owner: 'SECRET-OWNER-3', tier: 'fast', link: 'SECRET-LINK-7' },
  ]);
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents: [{ name: 'lead_one', category: 'primary', lead: true }], adminIds: new Set() }));
  assert.doesNotMatch(out, /SECRET-CALLER-9|SECRET-OWNER-3|SECRET-LINK-7/);
  assert.doesNotMatch(out, /caller_id|caller_kind|owner/i);
  assert.match(out, /- lead_one/);
});

// The old tests, adapted: long waits, the lead-only tool, and the registration on the SDK and the gateway tool lists.
test('usageSummary: a section for long waits on workers when an agent has two and no build partner', () => {
  const f = makeDb([{ agent: 'ana_admin', model: 'anthropic/big', provider: 'anthropic', cost: 0.1 }]);
  const lwFile = path.join(tempDir(), 'long-waits.jsonl');
  const now = Date.now();
  const row = (agent, ago, minutes) => JSON.stringify({ at: new Date(now - ago).toISOString(), agent, tool: 'spawn_workers', minutes });
  fs.writeFileSync(lwFile, [row('ana_admin', 3600000, 12), row('ana_admin', 2 * 86400000, 31), row('lead_one', 3600000, 20), row('lead_one', 7200000, 20), row('kim_helper', 3600000, 12), row('kim_helper', 7200000, 12)].join('\n') + '\n');
  const isLead = (n) => n === 'lead_one';
  const agents = [
    { name: 'lead_one', category: 'primary', lead: true },
    { name: 'kim_helper', category: 'primary', owner: 'u-member' },
    { name: 'ana_admin', category: 'specialist', owner: 'u-admin' },
  ];
  const out = tu.usageSummary({ hours: 168 }, deps(f, { agents, adminIds: new Set(['u-admin']), longWaitsFile: lwFile, isLead, zone: 'UTC' }));
  assert.match(out, /\nLong waits on workers \(this week, no build partner\):\n- ana_admin: 2 times, longest 31 min \(\d{4}-\d\d-\d\d(, \d{4}-\d\d-\d\d)?\)/);
  assert.match(out, /- kim_helper: 2 times, longest 12 min/, "a member's agent: counts only");
  assert.doesNotMatch(out, /- lead_one: \d+ times/, 'a lead is not listed');
  assert.ok(out.length <= 3000);
  const none = tu.usageSummary({ hours: 168 }, deps(f, { agents, adminIds: new Set(['u-admin']), longWaitsFile: path.join(tempDir(), 'none.jsonl'), isLead }));
  assert.doesNotMatch(none, /Long waits/);
});

test('team_usage: a lead agent gets the summary; days are clamped to 1..30 and default to 7', () => {
  const f = makeDb([
    { agent: 'lead_one', model: 'm1', provider: 'claude-sdk', cost: 0.01 },
    { agent: 'lead_one', model: 'm1', provider: 'claude-sdk', cost: 0.01, ago: 10 * MS.day },
    { agent: 'lead_one', model: 'm1', provider: 'claude-sdk', cost: 0.01, ago: 20 * MS.day },
  ]);
  const agents = [{ name: 'lead_one', category: 'primary', lead: true }];
  const run = (args) => tu.runTeamUsage('lead_one', args, deps(f, { agents, adminIds: new Set(), isLead: (n) => n === 'lead_one' }));
  assert.match(run({}), /last 7 days[\s\S]*lead_one \(primary\): 1 turn,/);
  assert.match(run({ days: 30 }), /last 30 days[\s\S]*3 turns/);
  assert.match(run({ days: 99 }), /last 30 days/); assert.match(run({ days: 0 }), /last 7 days/); assert.match(run({ days: 'x' }), /last 7 days/);
  assert.match(run({ days: 1 }), /last 1 day /);
});

test('team_usage refuses a non-lead, a member\'s agent (even flagged lead), an unknown caller, and a temporary worker of a non-lead', () => {
  const f = makeDb([{ agent: 'lead_one', model: 'm1', provider: 'claude-sdk', cost: 0.01 }]);
  const refused = /Only a lead agent may use this/;
  const lead = (n) => n === 'lead_one' || n === 'kim_helper';   // kim_helper is flagged a lead but is a member's agent
  const parents = { 'tw-a': 'scout', 'tw-b': 'lead_one', 'tw-c': 'kim_helper', 'tw-check': null };
  const agents = [
    { name: 'lead_one', category: 'primary', lead: true },
    { name: 'scout', category: 'worker' },
    { name: 'kim_helper', category: 'primary', owner: 'u-member' },
  ];
  const d = deps(f, { agents, adminIds: new Set(['u-admin']), isLead: lead, parentOf: (n) => (n in parents ? parents[n] : undefined) });
  assert.match(tu.runTeamUsage('scout', {}, d), refused, 'a worker is not a lead');
  assert.match(tu.runTeamUsage('kim_helper', {}, d), refused, "a member's agent never");
  assert.match(tu.runTeamUsage('nobody', {}, d), refused);
  assert.match(tu.runTeamUsage('tw-a', {}, d), refused, "a temporary worker of a non-lead");
  assert.match(tu.runTeamUsage('tw-c', {}, d), refused, "a temporary worker of a member's agent");
  assert.match(tu.runTeamUsage('tw-check', {}, d), refused, 'a hub-internal check agent has no parent');
  assert.match(tu.runTeamUsage('lead_one', {}, d), /counts only/);
  assert.match(tu.runTeamUsage('tw-b', {}, d), /counts only/, 'a temporary worker counts as its parent');
  assert.match(tu.runTeamUsage('lead_one', {}, { ...d, parentOf: () => { throw new Error('boom'); } }), refused, 'fails closed');
});

test('team_usage is registered on the SDK and the gateway/Codex tool lists, with the lead-only description, and classified as a read', () => {
  const sdk = fs.readFileSync(path.join(REAL, 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(sdk, /name: teamUsageLib\.TOOL_NAME,\n\s+description: teamUsageLib\.TOOL_DESCRIPTION,[\s\S]{0,300}handler: async \(args\) => handleTeamUsage\(agentName, args \|\| \{\}\)/, 'gateway (the list Codex shares through the bridge)');
  assert.match(sdk, /sdk\.tool\(teamUsageLib\.TOOL_NAME, teamUsageLib\.TOOL_DESCRIPTION,[\s\S]{0,200}handleTeamUsage\(agentName, args\)/, 'the SDK server');
  assert.strictEqual(tu.TOOL_NAME, 'team_usage');
  assert.strictEqual(tu.TOOL_DESCRIPTION, 'Lead only: how agents were used over the last days, from the usage ledger: turns, failures, models, who started the turns, cost at API prices (plan turns are not a bill), and temporary workers under the agent that started them. Counts only. For deciding whether a permanent worker would help or an agent uses too big a model for routine work.');
  assert.match(sdk, /async function handleTeamUsage\(agentName, args\) \{[\s\S]{0,400}isLead: isLeadAgent[\s\S]{0,300}temporalWorkers\.getVirtual\(n\)/);
  const set = fs.readFileSync(path.join(REAL, 'lib', 'tool-policy.js'), 'utf8');
  assert.match(set, /const HUB_READ = new Set\([^;]*'team_usage'/);
  assert.doesNotMatch(set, /HUB_(WRITE_INSIDE|DELEGATE) = new Set\([^;]*'team_usage'/);
});

// Review r1 (Sonnet F2): team_usage appears in a tool list only for an admin-side lead and only while worker-proposals is on.
test('r1: team_usage is offered only to an admin-side lead while worker-proposals is on, on both tool paths', () => {
  const sdk = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.strictEqual((sdk.match(/\.\.\.\(teamUsageOffered\(agentName\) \? \[/g) || []).length, 2, 'gateway/Codex list and SDK tools');
  assert.match(sdk, /function teamUsageOffered\(agentName\) \{\n\s+try \{\n\s+if \(!require\('\.\/behaviour-changes'\)\.isOn\('worker-proposals'\)\) return false;/);
});