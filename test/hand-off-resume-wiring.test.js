'use strict';
// Hand-offs that resume by themselves, the wiring pieces: plan-limit detection (lib/plan-limit.js), the plan lookups,
// the autoResume setting and its record, and the words the task views show. No sdk-chat, no data directory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const pl = require('../lib/plan-limit');
const pacing = require('../lib/provider-pacing');
const tv = require('../lib/tasks-view');
const apply = require('../lib/settings-apply');
const G = require('../lib/ui-settings-groups');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const NOW = Date.parse('2026-12-04T15:00:00Z');
const HOUR = 3600000;
const deps = { classify: pacing.classify, now: () => NOW };

// ---- limit detection ----
test('a plan_refused event is a plan limit; seconds and ISO reset times both become ISO', () => {
  assert.deepStrictEqual(pl.planLimitFrom({ type: 'plan_refused', resetsAt: '2026-12-04T20:00:00.000Z' }, deps).resetsAt, '2026-12-04T20:00:00.000Z');
  assert.strictEqual(pl.planLimitFrom({ type: 'plan_refused' }, deps).resetsAt, null);
  assert.strictEqual(pl.isoOf(1796400000), new Date(1796400000 * 1000).toISOString());
  assert.strictEqual(pl.isoOf('nonsense'), null);
});

test('a rate_limit_info with status rejected is a plan limit with its reset time; any other status is not', () => {
  const l = pl.planLimitFrom({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1796400000 }, deps);
  assert.strictEqual(l.resetsAt, new Date(1796400000 * 1000).toISOString());
  assert.match(l.reason, /five_hour/);
  assert.strictEqual(pl.planLimitFrom({ status: 'allowed', resetsAt: 1796400000 }, deps), null);
});

test('a rate_limit turn error with plan wording is a plan limit; retry-after gives the reset time', () => {
  const l = pl.planLimitFrom(new Error('You have hit your usage limit. Resets in 2 hours'), deps);
  assert.ok(l);
  assert.strictEqual(l.resetsAt, new Date(NOW + 2 * HOUR).toISOString());
  const ev = pl.planLimitFrom({ type: 'turn_error', kind: 'rate_limit', message: 'out of extra usage, resets at 5pm' }, deps);
  assert.ok(ev && ev.resetsAt === null);
});

test('other errors are not a plan limit: a plain 429, an overload, a crash, ordinary text', () => {
  assert.strictEqual(pl.planLimitFrom(new Error('429 too many requests'), deps), null);
  assert.strictEqual(pl.planLimitFrom({ type: 'turn_error', kind: 'overloaded', message: 'usage limit' }, deps), null);
  assert.strictEqual(pl.planLimitFrom(new Error('process stopped unexpectedly'), deps), null);
  assert.strictEqual(pl.planLimitFrom('all fine', deps), null);
  assert.strictEqual(pl.planLimitFrom(null, deps), null);
});

test('the turn tracker: null for a completed turn, the first limit for a refused one', () => {
  const ok = pl.createLimitTracker(deps);
  ok.note({ type: 'reasoning', text: 'x' });
  assert.strictEqual(ok.limit(), null);
  const t = pl.createLimitTracker(deps);
  t.note({ type: 'plan_refused', resetsAt: '2026-12-04T20:00:00.000Z' });
  t.note({ type: 'turn_error', kind: 'rate_limit', message: 'usage limit reached' });
  assert.deepStrictEqual(t.limit(), { resetsAt: '2026-12-04T20:00:00.000Z', reason: 'The Claude plan refused the turn.' });
  const e = pl.createLimitTracker(deps);
  e.note({ type: 'turn_error', kind: 'rate_limit', message: 'You hit your limit, resets in 30 minutes' });
  assert.strictEqual(e.limit().resetsAt, new Date(NOW + 30 * 60000).toISOString());
});

// ---- plan lookups with injected usage ----
const claude = (over = {}) => ({
  refusedFor: () => ({ refused: false, resetsAt: null, family: 'sonnet' }),
  snapshot: () => ({ fetchedAt: new Date(NOW - 60000).toISOString(), available: true, windows: {} }),
  ...over,
});
const codex = (limits, readAt = new Date(NOW - 60000).toISOString()) => ({ snapshot: () => ({ readAt, limits }) });

test('planResetFor: claude-sdk uses refusedFor, else the earliest rejected window; codex-cli the reached limit; others null', () => {
  const a = { planUsage: claude({ refusedFor: () => ({ refused: true, resetsAt: '2026-12-04T20:00:00Z', family: 'sonnet' }) }) };
  assert.strictEqual(pl.planResetFor('claude-sdk/sonnet', a), '2026-12-04T20:00:00.000Z');
  const b = { planUsage: claude({ snapshot: () => ({ windows: { five_hour: { rejected: true, resets_at: '2026-12-04T19:00:00Z' }, seven_day: { rejected: true, resets_at: '2026-12-08T19:00:00Z' } } }) }) };
  assert.strictEqual(pl.planResetFor('claude-sdk/sonnet', b), '2026-12-04T19:00:00.000Z');
  const c = { codexUsage: codex([{ id: 'codex', reached: true, reachedUntil: '2026-12-04T22:00:00Z' }]) };
  assert.strictEqual(pl.planResetFor('codex-cli/gpt', c), '2026-12-04T22:00:00.000Z');
  assert.strictEqual(pl.planResetFor('openai/x', { ...a, ...c }), null);
  assert.strictEqual(pl.planResetFor(null, a), null);
  assert.strictEqual(pl.planResetFor('claude-sdk/sonnet', { planUsage: { refusedFor() { throw new Error('x'); } } }), null);
});

test('planAvailable: true only when fresh data says the plan is not refusing; null when unknown', () => {
  const now = () => NOW;
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude(), now }), true);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude({ refusedFor: () => ({ refused: true, family: 'sonnet' }) }), now }), false);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude({ snapshot: () => ({ fetchedAt: new Date(NOW - 3 * HOUR).toISOString() }) }), now }), null, 'stale data says nothing');
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude({ snapshot: () => ({ fetchedAt: null }) }), now }), null);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude({ refusedFor: () => ({ refused: false, family: null }) }), now }), null, 'not a Claude-client model');
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([{ reached: false }]), now }), true);
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([{ reached: true }]), now }), false);
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([]), now }), null);
  assert.strictEqual(pl.planAvailable('ollama/x', { planUsage: claude(), now }), null);
});

// ---- the setting and its record ----
test('autoResume: a boolean setting, switch on by default next to autoRecover, record OPT-1113', () => {
  assert.ok(apply.BOOL_KEYS ? apply.BOOL_KEYS.includes('autoResume') : /BOOL_KEYS = \[[^\]]*'autoResume'/.test(read('lib/settings-apply.js')));
  assert.match(read('lib/settings.js'), /'autoResume'/);
  const row = G.p5cByOpt('OPT-1113');
  assert.ok(row);
  assert.strictEqual(row.key, 'autoResume');
  assert.strictEqual(row.kind, 'switch');
  assert.strictEqual(row.on, true);
  assert.strictEqual(row.id, 'st-p5c-autoResume');
  const j = JSON.parse(read('templates/settings-records.json'));
  const recs = Array.isArray(j) ? j : j.records;
  const rec = recs.find((r) => r.id === 'OPT-1113');
  assert.ok(rec);
  assert.strictEqual(rec.storedAs, 'settings.autoResume');
  assert.deepStrictEqual(rec.labels, ['autoResume']);
  assert.strictEqual(rec.who, 'admin');
  assert.strictEqual(rec.name, row.name);
  assert.deepStrictEqual(rec.anchors, [{ surface: 'desktop', selector: '#st-p5c-autoResume' }]);
  for (const f of ['what', 'when', 'risk', 'def']) assert.ok(!/\bhub\b/i.test(rec[f]), `${f}: plain words`);
  const feats = JSON.parse(read('templates/features.json'));
  const all = Array.isArray(feats) ? feats : feats.features;
  assert.ok(all.some((f) => (f.settings || []).includes('OPT-1113')), 'a feature entry names the setting');
});

// ---- the task views ----
const ho = (id, o = {}) => ({ id, caller: 'lead', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, endedAt: null, ...o });
const viewDeps = (hos) => ({
  handOffs: () => hos, jobs: () => [], workers: () => [], scheduled: () => [], research: () => [],
  display: (n) => n, canAccessAgent: () => true, isAdmin: true, now: () => NOW, readStatus: () => null, zoneFor: () => 'UTC', personName: () => null,
});

test('planWaitWords: with and without a reset time', () => {
  assert.strictEqual(tv.planWaitWords({ planWait: { resetsAt: '2026-12-04T17:30:00Z' } }, 'UTC', NOW), 'Waiting for the plan to reset (resets at 5:30 PM).');
  assert.strictEqual(tv.planWaitWords({ planWait: { resetsAt: null } }, 'UTC', NOW), 'Waiting for the plan to reset.');
});

test('the list: waiting_plan is a working row that says it waits for the plan; a restart-queued one says it resumes', () => {
  const r = tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: viewDeps([
    ho('ho-00000001', { state: 'waiting_plan', planWait: { since: NOW - 60000, resetsAt: '2026-12-04T17:30:00Z', reason: 'x', lastProbe: null } }),
    ho('ho-00000002', { state: 'queued', startedAt: null, resumeAt: NOW + 15000, resumeWhy: 'restart', resumes: 1 }),
  ]) });
  const a = r.rows.find((x) => x.id === 'ho-00000001'), b = r.rows.find((x) => x.id === 'ho-00000002');
  assert.strictEqual(a.state, 'working');
  assert.strictEqual(a.statusLine, 'Waiting for the plan to reset (resets at 5:30 PM).');
  assert.strictEqual(b.state, 'queued');
  assert.strictEqual(b.queuedBehind, 'Resuming after a restart');
});

test('the project view: the same words on the project line of a hand-off', () => {
  const r = tv.buildProjects({ viewer: { key: 'owner', isAdmin: true }, deps: { ...viewDeps([
    ho('ho-00000001', { state: 'waiting_plan', planWait: { since: NOW - 60000, resetsAt: null, reason: 'x', lastProbe: null } }),
    ho('ho-00000002', { state: 'queued', startedAt: null, resumeAt: NOW + 15000, resumeWhy: 'restart', resumes: 1 }),
  ]), turns: () => [], consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [], activity: () => new Map(), projects: () => [], turnProject: () => null }, });
  const a = r.projects.find((x) => x.id === 'solo-ho-00000001'), b = r.projects.find((x) => x.id === 'solo-ho-00000002');
  assert.ok(a && b, 'both show');
  assert.strictEqual(a.state, 'working');
  assert.strictEqual(a.line.text, 'Waiting for the plan to reset.');
  assert.strictEqual(b.line.text, 'Resuming after a restart');
});

test('waitMsOf reads long waits without the 15 minute cap of provider-pacing', () => {
  assert.strictEqual(pl.waitMsOf('Resets in 2 hours 30 minutes'), 2.5 * HOUR);
  assert.strictEqual(pl.waitMsOf('retry-after: 90'), 90000);
  assert.strictEqual(pl.waitMsOf('resets at 5pm'), null);
  assert.strictEqual(pl.waitMsOf(''), null);
});

// ---- review r1 fixes ----
test('planAvailable since: an observation older than the refusal says nothing; a newer one answers', () => {
  const now = () => NOW;
  const at = new Date(NOW - 60000).toISOString();   // the observation
  const before = { since: NOW - 30000 }, after = { since: NOW - 120000 };
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude(), now, ...before }), null);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude(), now, ...after }), true);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude({ refusedFor: () => ({ refused: true, family: 'sonnet' }) }), now, ...after }), false);
  assert.strictEqual(pl.planAvailable('claude-sdk/sonnet', { planUsage: claude(), now, since: Date.parse(at) }), null, 'strictly newer');
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([{ reached: false }]), now, ...before }), null);
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([{ reached: false }]), now, ...after }), true);
  assert.strictEqual(pl.planAvailable('codex-cli/gpt', { codexUsage: codex([{ reached: true }]), now, ...after }), false);
});

test('the project view: a hand-off that stopped while waiting for the plan says so, not "a restart"', () => {
  const stopped = (cause) => tv.buildProjects({ viewer: { key: 'owner', isAdmin: true }, deps: { ...viewDeps([
    ho('ho-00000003', { state: 'interrupted', endedAt: NOW - 1000, report: { kind: 'interrupted', cause, state: 'pending' } }),
  ]), turns: () => [], consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [], activity: () => new Map(), projects: () => [], turnProject: () => null } })
    .housekeeping.find((x) => x.id === 'ho-00000003');
  assert.strictEqual(stopped('plan').line, 'Stopped while waiting for the plan to reset.');
  assert.strictEqual(stopped('restart').line, 'Interrupted by a restart.');
});

test('turnModelFrom: a real model name is the turn model; hub stand-ins and empty values are not', () => {
  const { turnModelFrom } = require('../lib/plan-limit');
  assert.strictEqual(turnModelFrom('gateway', 'claude-sdk/opus'), null);
  assert.strictEqual(turnModelFrom('agent-hub', 'claude-sdk/opus'), null);
  assert.strictEqual(turnModelFrom('tiger-team', 'claude-sdk/opus'), null);
  assert.strictEqual(turnModelFrom('', 'claude-sdk/opus'), null);
  assert.strictEqual(turnModelFrom(undefined, 'claude-sdk/opus'), null);
  assert.strictEqual(turnModelFrom(42, 'claude-sdk/opus'), null);
  // the stream carries the name without the provider prefix: the configured form comes back, so the two compare equal
  assert.strictEqual(turnModelFrom('opus', 'claude-sdk/opus'), 'claude-sdk/opus');
  assert.strictEqual(turnModelFrom('claude-sdk/opus', 'claude-sdk/opus'), 'claude-sdk/opus');
  // another model (a plan fallback or an auto pick) is reported as it is
  assert.strictEqual(turnModelFrom('sonnet', 'claude-sdk/opus'), 'sonnet');
  assert.strictEqual(turnModelFrom('sonnet', null), 'sonnet');
});
