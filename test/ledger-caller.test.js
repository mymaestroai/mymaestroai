'use strict';
// Ledger rows carry the link a call was made for and who started the turn (link, caller_kind, caller_id).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createLedger } = require('../lib/ledger');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const T0 = Date.parse('2026-11-20T12:00:00Z');
function mk(cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcaller-')); dirs.push(dir);
  const file = path.join(dir, 'ledger.db');
  const l = createLedger({ file, stateFile: null, getCaps: () => cfg, getZone: () => 'UTC', getAgents: () => [], now: () => T0 });
  return { l, file, dir };
}
const rows = (file) => { const d = new Database(file, { readonly: true }); try { return d.prepare('SELECT * FROM turns ORDER BY id').all(); } finally { d.close(); } };
const pay = (l, usd, extra = {}) => l.record({ agent: 'agent-a', model: 'anthropic/claude-sonnet-5-5', costUsd: usd, ...extra });

test('a row recorded with link, callerKind and callerId stores them', () => {
  const { l, file } = mk();
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, link: ' link-a ', callerKind: 'token', callerId: ' abc123abc123 ' });
  const [r] = rows(file);
  assert.equal(r.link, 'link-a');
  assert.equal(r.caller_kind, 'token');
  assert.equal(r.caller_id, 'abc123abc123');
});

test('a row written without them has NULL in all three', () => {
  const { l, file } = mk();
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1 });
  const [r] = rows(file);
  assert.equal(r.link, null); assert.equal(r.caller_kind, null); assert.equal(r.caller_id, null);
});

test('bad values are stored as NULL', () => {
  const { l, file } = mk();
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, callerKind: 'admin', callerId: 'abc123abc123' });
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, link: '', callerKind: 'person', callerId: 'x' });
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, link: 'x'.repeat(101) });
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, callerId: 'abc123abc123' });
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, callerKind: 'hub', callerId: 'y'.repeat(201) });
  const r = rows(file);
  assert.equal(r[0].caller_kind, null); assert.equal(r[0].caller_id, null);
  assert.equal(r[1].link, null); assert.equal(r[1].caller_kind, 'person');
  assert.equal(r[2].link, null);
  assert.equal(r[3].caller_kind, null); assert.equal(r[3].caller_id, null, 'callerId without callerKind');
  assert.equal(r[4].caller_kind, 'hub'); assert.equal(r[4].caller_id, null);
});

test('a database made by the old schema gains the three columns on open; the old row reads NULL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcaller-')); dirs.push(dir);
  const file = path.join(dir, 'ledger.db');
  const d = new Database(file);
  d.exec(`CREATE TABLE turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, agent TEXT NOT NULL, origin TEXT, model TEXT, provider TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, cost_source TEXT, duration_ms INTEGER, tools INTEGER, ok INTEGER
  ); CREATE INDEX turns_day_agent ON turns(day, agent); CREATE INDEX turns_ts ON turns(ts); ALTER TABLE turns ADD COLUMN tier TEXT;`);
  d.prepare(`INSERT INTO turns (ts, day, agent, model, provider, cost_usd, cost_source, ok) VALUES (?,?,?,?,?,?,?,?)`)
    .run(new Date(T0).toISOString(), '2026-11-20', 'agent-a', 'anthropic/x', 'anthropic', 1.5, 'reported', 1);
  d.close();
  const l = createLedger({ file, stateFile: null, getCaps: () => ({}), getZone: () => 'UTC', getAgents: () => [], now: () => T0 });
  l.today();   // opens the database
  const [old] = rows(file);
  assert.ok('link' in old && 'caller_kind' in old && 'caller_id' in old);
  assert.equal(old.link, null); assert.equal(old.caller_kind, null); assert.equal(old.caller_id, null);
  l.record({ agent: 'agent-a', model: 'claude-sonnet-5-5', costUsd: 0.1, link: 'link-a' });
  assert.equal(rows(file)[1].link, 'link-a');
  const v = new Database(file, { readonly: true });
  try { assert.ok(v.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='turns_link_ts'").get()); } finally { v.close(); }
});

test('monthlySpend({ excludeLinks }) leaves out link rows; the monthly gate still counts them', () => {
  const { l } = mk({ monthlyUsd: 10, monthlyResetDay: 1 });
  pay(l, 3);
  pay(l, 20, { link: 'link-a', callerKind: 'net', callerId: 'abc123abc123' });
  pay(l, null, { link: 'link-a', inputTokens: undefined, outputTokens: undefined });
  const all = l.monthlySpend();
  const own = l.monthlySpend({ excludeLinks: true });
  assert.equal(all.total, 23);
  assert.equal(own.total, 3);
  assert.equal(own.turns, 1);
  assert.equal(own.unpriced, 0);
  assert.ok(all.unpriced >= 0 && all.turns >= 2);
  assert.equal(own.over, false);
  assert.ok(l.monthlyGate({ provider: 'anthropic', agent: 'agent-a', turnStartedAt: T0 + 1000 }).refused, 'link rows alone took the month over the cap');
});

test('monthlyGate refuses when only link rows took the month over the cap', () => {
  const { l } = mk({ monthlyUsd: 10, monthlyResetDay: 1 });
  pay(l, 12, { link: 'link-a' });
  assert.equal(l.monthlySpend({ excludeLinks: true }).total, 0);
  assert.ok(l.monthlyGate({ provider: 'anthropic', agent: 'agent-a', turnStartedAt: T0 + 1000 }).refused);
});

test('sdk-chat wiring: the helper exists and all three ledger.record calls spread it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(src.includes('function ledgerCallerOf('));
  assert.equal(src.split('ledger.record({ agent: agentName').length - 1, 3);
  assert.equal(src.split('ledger.record({ agent: agentName, ...ledgerCallerOf(agentName)').length - 1, 3);
});

test('ledgerCallerOf reads the link from turn.net and the caller from turn.starter; no starter = the hub', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const s = src.indexOf('function ledgerCallerOf(');
  const body = src.slice(s, src.indexOf('\n}\n', s) + 2);
  const turnRegistry = new Map();
  const virtuals = new Map([['tw-agent-a-1', { parent: 'agent-a' }], ['tw-tw-2', { parent: 'tw-agent-a-1' }], ['tw-orphan', { parent: 'nobody-here' }], ['tw-loop', { parent: 'tw-loop' }]]);
  const ctx = { turnRegistry, temporalWorkers: { getVirtual: (n) => virtuals.get(n) } };
  vm.createContext(ctx);
  vm.runInContext(body, ctx);
  const f = ctx.ledgerCallerOf;
  assert.deepEqual({ ...f('nobody') }, {});
  turnRegistry.set('agent-a', { net: { linkId: 'link-a' }, starter: { kind: 'net', id: 'link-a' } });
  assert.deepEqual({ ...f('agent-a') }, { link: 'link-a', callerKind: 'net', callerId: 'link-a' });
  turnRegistry.set('agent-b', { starter: { kind: 'token', id: 'abc123abc123' } });
  assert.deepEqual({ ...f('agent-b') }, { link: undefined, callerKind: 'token', callerId: 'abc123abc123' });
  turnRegistry.set('agent-c', {});
  assert.deepEqual({ ...f('agent-c') }, { link: undefined, callerKind: 'hub', callerId: undefined });
  turnRegistry.set('agent-d', { net: { linkId: 7 } });
  assert.equal(f('agent-d').link, undefined);
  // A temporary worker's turn counts for its registered root, however deep.
  assert.deepEqual({ ...f('tw-agent-a-1') }, { link: 'link-a', callerKind: 'net', callerId: 'link-a' });
  assert.deepEqual({ ...f('tw-tw-2') }, { link: 'link-a', callerKind: 'net', callerId: 'link-a' });
  assert.deepEqual({ ...f('tw-orphan') }, {});
  assert.deepEqual({ ...f('tw-loop') }, {});
});

test('ledger.available() is true for a database that opened and false for a path that is a folder', () => {
  const { l } = mk();
  assert.equal(l.available(), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcaller-')); dirs.push(dir);
  const bad = createLedger({ file: dir, stateFile: null, getCaps: () => ({}), getZone: () => 'UTC', getAgents: () => [], now: () => T0 });
  const realErr = console.error; console.error = () => {};
  try { assert.equal(bad.available(), false); } finally { console.error = realErr; }
});

test('netModelUse: sums one link\'s _model rows since a time; plan and API cost kept apart; other links, kinds and agents left out', () => {
  const { l } = mk();
  const net = (id, model, i, o, usd, extra = {}) => l.record({ agent: '_model', model, inputTokens: i, outputTokens: o, costUsd: usd, callerKind: 'net', callerId: id, ...extra });
  net('ln-a', 'claude-sdk/claude-sonnet-5-5', 100, 50, 0.25);
  net('ln-a', 'codex-cli/gpt-x', 10, 5, 0.05);
  net('ln-a', 'anthropic/claude-sonnet-5-5', 1000, 500, 1.5);
  net('ln-a', 'local/qwen', 7, 3, 0);
  net('ln-b', 'anthropic/claude-sonnet-5-5', 5, 5, 9);
  l.record({ agent: '_model', model: 'anthropic/x', inputTokens: 1, outputTokens: 1, costUsd: 4, callerKind: 'token', callerId: 'ln-a' });
  l.record({ agent: 'agent-a', model: 'anthropic/x', inputTokens: 1, outputTokens: 1, costUsd: 4, callerKind: 'net', callerId: 'ln-a' });
  const u = l.netModelUse('ln-a', T0 - 1000);
  assert.equal(u.calls, 4);
  assert.equal(u.inputTokens, 1117); assert.equal(u.outputTokens, 558);
  assert.ok(Math.abs(u.planUsd - 0.3) < 1e-9);
  assert.ok(Math.abs(u.moneyUsd - 1.5) < 1e-9);
  assert.deepEqual(l.netModelUse('ln-a', T0 + 1000), { calls: 0, inputTokens: 0, outputTokens: 0, planUsd: 0, moneyUsd: 0 }, 'nothing since a later time');
  assert.equal(l.netModelUse('nobody', 0).calls, 0);
  assert.equal(l.netModelUse("x' OR '1'='1", 0).calls, 0, 'the id is a parameter');
});
