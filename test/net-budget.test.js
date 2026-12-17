'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A throwaway install: estimate() asks the gateway client where a bare model id goes, and that reads the settings.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const inst = makeIsolatedInstall('net-budget-', { copy: ['templates/settings-records.json'] });
const { createBudget, estimate, effectiveLimits, DEFAULT_LIMITS, DEFAULT_RESERVE_PCT, WORST_PRICE, REFUSALS } = require(path.join(inst.lib, 'net', 'budget'));
const { PRICES } = require(path.join(inst.lib, 'ledger'));
test.after(() => { try { fs.rmSync(inst.root, { recursive: true, force: true }); } catch {} });

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'net-budget-'));
const BIG = { rpm: 1000, concurrent: 1000, tokensPerDay: 1e9, costPerDay: 1e6 };
function make(over = {}) {
  const dir = tmp();
  const file = path.join(dir, 'b.db');
  const clock = { t: Date.parse('2026-06-15T12:00:00') };
  const opts = { file, now: () => clock.t, isOn: () => true, getLinkState: () => 'active', getLimits: () => ({ ...BIG }), getMonthly: () => ({ cap: null }), getReservePct: () => 20, ...over };
  return { b: createBudget(opts), file, clock, opts };
}
const req = (o = {}) => ({ linkId: 'link-a', agent: 'agent-a', estTokens: 100, estCost: 0, paid: false, ...o });

test('10 concurrent requests against a budget of 3 token-wise: exactly 3 pass', async () => {
  const { b } = make({ getLimits: () => ({ ...BIG, tokensPerDay: 300 }) });
  const rs = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => b.reserve(req()))));
  assert.strictEqual(rs.filter((r) => r.ok).length, 3);
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.code === 'tokens-per-day'));
});

test('concurrent limit 3: exactly 3 pass; after settling one, one more passes', async () => {
  const { b } = make({ getLimits: () => ({ ...BIG, concurrent: 3 }) });
  const rs = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => b.reserve(req()))));
  const ok = rs.filter((r) => r.ok);
  assert.strictEqual(ok.length, 3);
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.code === 'concurrent'));
  assert.strictEqual(b.reserve(req()).ok, false);
  b.settle(ok[0].handle, { inputTokens: 1, outputTokens: 1 });
  assert.strictEqual(b.reserve(req()).ok, true);
  assert.strictEqual(b.reserve(req()).ok, false);
});

test('dropped stream books the reservation', () => {
  const { b } = make();
  const r = b.reserve(req({ estTokens: 500, estCost: 0.25, paid: true }));
  assert.ok(r.ok);
  const s = b.settle(r.handle, null);
  assert.deepStrictEqual(s, { tokens: 500, cost: 0.25, costSource: 'reserved' });
  const u = b.usage('link-a');
  assert.strictEqual(u.tokens, 500);
  assert.strictEqual(u.cost, 0.25);
  assert.strictEqual(u.open, 0);
  assert.strictEqual(u.requests, 1);
});

test('restart between reserve and settle books the estimates', () => {
  const { b: a, opts } = make({ getLimits: () => ({ ...BIG, concurrent: 1 }) });
  const r = a.reserve(req({ estTokens: 700, estCost: 0.7, paid: true }));
  assert.ok(r.ok);
  const b = createBudget(opts);
  const u = b.usage('link-a');
  assert.strictEqual(u.open, 0);
  assert.strictEqual(u.tokens, 700);
  assert.strictEqual(u.cost, 0.7);
  assert.strictEqual(b.reserve(req()).ok, true);   // concurrent count was 0
  const again = b.settle(r.handle, { inputTokens: 1, outputTokens: 1, costUsd: 99 });
  assert.deepStrictEqual(again, { tokens: 700, cost: 0.7, costSource: 'restart' });
});

test('owner reserve keeps the rest of the month', () => {
  const m = { cap: 100, start: Date.parse('2026-06-01T00:00:00'), end: Date.parse('2026-07-01T00:00:00'), spentOutsideLinks: 70 };
  const { b } = make({ getMonthly: () => m });
  const first = b.reserve(req({ estCost: 5, paid: true }));
  assert.ok(first.ok);
  b.settle(first.handle, { inputTokens: 10, outputTokens: 10, costUsd: 5 });
  const second = b.reserve(req({ estCost: 5, paid: true }));
  assert.ok(second.ok);   // 70 + 5 + 5 = 80
  const third = b.reserve(req({ estCost: 0.01, paid: true }));
  assert.strictEqual(third.ok, false);
  assert.strictEqual(third.code, 'install-reserve');
  assert.strictEqual(b.reserve(req({ estCost: 0 })).ok, true);
  const free = make({ getMonthly: () => ({ cap: null }) });
  assert.strictEqual(free.b.reserve(req({ estCost: 50, paid: true })).ok, true);
});

test('rate limit per minute', () => {
  const { b, clock } = make({ getLimits: () => ({ ...BIG, rpm: 2 }) });
  assert.ok(b.reserve(req()).ok);
  assert.ok(b.reserve(req()).ok);
  const r = b.reserve(req());
  assert.strictEqual(r.code, 'rate');
  clock.t += 61000;
  assert.ok(b.reserve(req()).ok);
});

test('agent _model skips the rpm checks (model-serve limits each model itself) but keeps every other check; other agents still hit the rpm', () => {
  const m = (o = {}) => req({ agent: '_model', ...o });
  const { b } = make({ getLimits: () => ({ ...BIG, rpm: 6, concurrent: 8 }) });
  for (let i = 0; i < 6; i++) { const r = b.reserve(m()); assert.ok(r.ok, 'call ' + (i + 1)); b.settle(r.handle, { inputTokens: 1, outputTokens: 1, costUsd: 0 }); }
  assert.ok(b.reserve(m()).ok, 'the 7th model call in the minute is not refused by the link rpm 6');
  // the same limits do refuse an agent's reservation after 6
  const o = make({ getLimits: () => ({ ...BIG, rpm: 6, concurrent: 8 }) });
  for (let i = 0; i < 6; i++) assert.ok(o.b.reserve(req()).ok);
  assert.strictEqual(o.b.reserve(req()).code, 'rate');
  // the per-agent rpm is skipped for _model too
  const pa = make({ getLimits: () => ({ link: { ...BIG }, agent: { rpm: 1 } }) });
  assert.ok(pa.b.reserve(m()).ok); assert.ok(pa.b.reserve(m()).ok);
  assert.ok(pa.b.reserve(req()).ok); assert.strictEqual(pa.b.reserve(req()).code, 'rate');
  // every other check still applies to _model: concurrent
  const c = make({ getLimits: () => ({ ...BIG, rpm: 1, concurrent: 1 }) });
  assert.ok(c.b.reserve(m()).ok);
  assert.strictEqual(c.b.reserve(m()).code, 'concurrent');
});

test('agent _model is not held to the link-wide tokensPerDay (agents are); costPerDay still applies to it', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, tokensPerDay: 200000, costPerDay: 0.5 }) });
  for (let i = 0; i < 3; i++) assert.ok(b.reserve(req({ agent: '_model', estTokens: 100000 })).ok, 'model call ' + (i + 1));
  const o = make({ getLimits: () => ({ ...BIG, tokensPerDay: 200000 }) });
  assert.ok(o.b.reserve(req({ estTokens: 100000 })).ok);
  assert.ok(o.b.reserve(req({ estTokens: 100000 })).ok);
  assert.strictEqual(o.b.reserve(req({ estTokens: 100000 })).code, 'tokens-per-day');
  const c = make({ getLimits: () => ({ ...BIG, tokensPerDay: 200000, costPerDay: 0.5 }) });
  assert.ok(c.b.reserve(req({ agent: '_model', estCost: 0.4, paid: true })).ok);
  assert.strictEqual(c.b.reserve(req({ agent: '_model', estCost: 0.4, paid: true })).code, 'cost-per-day');
});

test('unknown price: worst-case price, in estimate and in settle', () => {
  assert.deepStrictEqual(WORST_PRICE, [Math.max(...PRICES.map((p) => p[1][0])), Math.max(...PRICES.map((p) => p[1][1]))]);
  const e = estimate({ model: 'mystery/x', inputTokens: 1000, maxOutputTokens: 2000 });
  assert.strictEqual(e.paid, true);
  assert.strictEqual(e.estTokens, 3000);
  assert.ok(Math.abs(e.estCost - (1000 * WORST_PRICE[0] + 2000 * WORST_PRICE[1]) / 1e6) < 1e-12);
  const { b } = make();
  const r = b.reserve({ linkId: 'link-a', agent: 'agent-a', ...e });
  assert.ok(r.ok);
  const s = b.settle(r.handle, { model: 'mystery/x', inputTokens: 400, outputTokens: 100 });
  assert.strictEqual(s.costSource, 'worst-case');
  assert.ok(Math.abs(s.cost - (400 * WORST_PRICE[0] + 100 * WORST_PRICE[1]) / 1e6) < 1e-12);
  assert.strictEqual(s.tokens, 500);
  assert.throws(() => estimate({ model: 'x/y', inputTokens: 1, maxOutputTokens: 0 }));
  assert.throws(() => estimate({ model: 'x/y', inputTokens: NaN, maxOutputTokens: 5 }));
});

test('known price is used for paid models', () => {
  const e = estimate({ model: 'claude-haiku-4-5', inputTokens: 1e6, maxOutputTokens: 1e6 });
  assert.strictEqual(e.paid, true);   // a bare claude* id goes out on the Anthropic API: paid
  const g = estimate({ model: 'openai/gpt-5', inputTokens: 1e6, maxOutputTokens: 1e6 });
  assert.strictEqual(g.paid, true);
  assert.ok(Math.abs(g.estCost - 11.25) < 1e-9);
});

test('plan and local models cost nothing', () => {
  for (const model of ['claude-sdk/claude-opus-5', 'codex-cli/gpt-5', 'ollama/llama', 'lmstudio/x', 'local/y']) {
    const e = estimate({ model, inputTokens: 1000, maxOutputTokens: 1000 });
    assert.strictEqual(e.estCost, 0, model);
    assert.strictEqual(e.paid, false, model);
  }
});

test('off means off: nothing is created', () => {
  const { b, file } = make({ isOn: () => false });
  const r = b.reserve(req());
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'off');
  assert.strictEqual(fs.existsSync(file), false);
});

test('unreadable and no-share refusals', () => {
  assert.strictEqual(make({ getLimits: () => { throw new Error('boom'); } }).b.reserve(req()).code, 'unreadable');
  assert.strictEqual(make({ getLimits: () => null }).b.reserve(req()).code, 'no-share');
  const m = make({ getMonthly: () => { throw new Error('boom'); } });
  assert.strictEqual(m.b.reserve(req({ estCost: 1, paid: true })).code, 'unreadable');
  assert.strictEqual(m.b.reserve(req({ estCost: 0 })).ok, true);   // free requests do not need the monthly figure
  assert.strictEqual(m.b.reserve(req({ linkId: '' })).code, 'bad-estimate');
  assert.strictEqual(m.b.reserve(req({ estTokens: 0 })).code, 'bad-estimate');
  assert.strictEqual(m.b.reserve(req({ estCost: -1 })).code, 'bad-estimate');
});

test('effectiveLimits: link limits (with defaults) and agent limits (only what the agent sets), kept apart', () => {
  const linkA = { limits: { rpm: 10, concurrent: 4, tokensPerDay: 1000, gpuMsPerDay: 500 }, agents: [{ agent: 'agent-a', limits: { rpm: 3, concurrent: 9, bytesPerDay: 77, costPerDay: -1 } }, { agent: 'agent-b' }] };
  const D = { costPerDay: DEFAULT_LIMITS.costPerDay, queueMax: DEFAULT_LIMITS.queueMax, fileMb: DEFAULT_LIMITS.fileMb };
  assert.deepStrictEqual(effectiveLimits(linkA, 'agent-a'), { link: { rpm: 10, concurrent: 4, tokensPerDay: 1000, ...D, gpuMsPerDay: 500 }, agent: { rpm: 3, concurrent: 9, bytesPerDay: 77 } });
  assert.deepStrictEqual(effectiveLimits(linkA, 'agent-b'), { link: { rpm: 10, concurrent: 4, tokensPerDay: 1000, ...D, gpuMsPerDay: 500 }, agent: {} });
  assert.deepStrictEqual(effectiveLimits({ limits: {}, agents: [] }, 'agent-a'), { link: { ...DEFAULT_LIMITS }, agent: {} });
  assert.deepStrictEqual(DEFAULT_LIMITS, { rpm: 6, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25 });
  assert.strictEqual(effectiveLimits(null, 'agent-a'), null);
  assert.deepStrictEqual(effectiveLimits({ limits: { rpm: -1, concurrent: 'x' } }, 'agent-a'), { link: { ...DEFAULT_LIMITS }, agent: {} });   // a bad value is never "unlimited"
});

test('only an active link may reserve; an unknown or unreadable state is refused', () => {
  for (const st of ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer', 'something-new', null, undefined]) {
    const { b, file } = make({ getLinkState: () => st });
    const r = b.reserve(req());
    assert.strictEqual(r.code, 'not-active', String(st));
    assert.strictEqual(fs.existsSync(file), false);
  }
  assert.strictEqual(make({ getLinkState: () => { throw new Error('boom'); } }).b.reserve(req()).code, 'unreadable');
  assert.strictEqual(make({ getLinkState: () => 'active' }).b.reserve(req()).ok, true);
});

test('default limits and link state come from lib/net/shares.js, read on every call', () => {
  const store = { link: { id: 'link-a', state: 'active' }, share: { limits: { rpm: 1000, concurrent: 2, tokensPerDay: 1e9, costPerDay: 1e6 }, agents: [] } };
  const fake = { getLink: () => store.link, sharesOf: () => store.share };
  {
    const { b } = make({ shares: fake, getLinkState: undefined, getLimits: undefined });
    assert.ok(b.reserve(req()).ok);
    assert.ok(b.reserve(req()).ok);
    assert.strictEqual(b.reserve(req()).code, 'concurrent');
    store.share = { limits: { concurrent: 5, tokensPerDay: 250 }, agents: [] };   // narrowed: applies at once
    assert.strictEqual(b.reserve(req()).code, 'tokens-per-day');
    store.link = { id: 'link-a', state: 'paused' };
    assert.strictEqual(b.reserve(req()).code, 'not-active');
    store.link = null;
    assert.strictEqual(b.reserve(req()).code, 'not-active');
    fake.getLink = () => { throw new Error('unreadable'); };
    assert.strictEqual(b.reserve(req()).code, 'unreadable');
  }
  // Without lib/net/shares.js (or when it throws) nothing passes: fail closed.
  const { b: none } = make({ shares: { getLink: () => { throw new Error('missing'); }, sharesOf: () => null }, getLinkState: undefined, getLimits: undefined });
  assert.strictEqual(none.reserve(req()).code, 'unreadable');
});

test('the owner reserve percentage is cleaned: anything but an integer 0-100 means the default', () => {
  const m = { cap: 100, start: Date.parse('2026-06-01T00:00:00'), end: Date.parse('2026-07-01T00:00:00'), spentOutsideLinks: 79 };
  assert.strictEqual(DEFAULT_RESERVE_PCT, 20);
  for (const bad of [150, -5, 12.5, '0', null, undefined]) {
    const { b } = make({ getMonthly: () => m, getReservePct: () => bad });
    assert.strictEqual(b.reserve(req({ estCost: 0.5, paid: true })).ok, true, String(bad));    // 79.5 <= 80
    assert.strictEqual(b.reserve(req({ estCost: 0.6, paid: true })).code, 'install-reserve', String(bad));
  }
  assert.strictEqual(make({ getMonthly: () => m, getReservePct: () => 0 }).b.reserve(req({ estCost: 20, paid: true })).ok, true);
  assert.strictEqual(make({ getMonthly: () => m, getReservePct: () => 100 }).b.reserve(req({ estCost: 0.01, paid: true })).code, 'install-reserve');
});

test('settle prices usage on the reserved model when the usage names none; settle never throws', () => {
  const { b } = make();
  const r = b.reserve(req({ model: 'openai/gpt-5.4-mini', estTokens: 2e6, estCost: 5, paid: true }));
  const s = b.settle(r.handle, { inputTokens: 1e6, outputTokens: 1e6 });
  assert.strictEqual(s.costSource, 'estimated');
  assert.ok(Math.abs(s.cost - 2.0) < 1e-9);
  const dir = tmp();
  const broken = createBudget({ file: dir, isOn: () => true, getLinkState: () => 'active', getLimits: () => ({ ...BIG }) });   // a folder, not a database
  assert.strictEqual(broken.reserve(req()).code, 'unreadable');
  assert.strictEqual(broken.settle('0123456789abcdef', null), null);
});

test('GPU and bytes are kept apart from cost and can limit', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, gpuMsPerDay: 1000, bytesPerDay: 5000 }) });
  const r = b.reserve(req({ estCost: 0.5, paid: true, estGpuMs: 0, estBytes: 0 }));
  b.settle(r.handle, { inputTokens: 10, outputTokens: 10, costUsd: 0.1, gpuMs: 1500, bytes: 10 });
  const u = b.usage('link-a');
  assert.strictEqual(u.cost, 0.1);
  assert.strictEqual(u.gpuMs, 1500);
  assert.strictEqual(u.bytes, 10);
  assert.strictEqual(b.reserve(req({ estGpuMs: 0, estBytes: 0 })).code, 'gpu-per-day');
  const c = make({ getLimits: () => ({ ...BIG, bytesPerDay: 100 }) });
  const r2 = c.b.reserve(req({ estBytes: 0 }));
  c.b.settle(r2.handle, { inputTokens: 1, outputTokens: 1, bytes: 100 });
  assert.strictEqual(c.b.reserve(req({ estBytes: 1 })).code, 'bytes-per-day');
  assert.strictEqual(c.b.reserve(req({ estBytes: 0 })).ok, true, 'a zero-byte reservation never fails on bytes');
});

test('zero-byte admission: an upload that used exactly the remaining bytesPerDay does not refuse the model admission that books 0', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, bytesPerDay: 1000 }) });
  const f = b.reserve(req({ agent: '_files', estBytes: 1000 }));
  assert.strictEqual(f.ok, true);
  b.settle(f.handle, { bytes: 1000 });
  assert.strictEqual(b.reserve(req({ agent: '_model', estBytes: 1 })).code, 'bytes-per-day');
  const m = b.reserve(req({ agent: '_model', estBytes: 0 }));
  assert.strictEqual(m.ok, true);
});

test('settle is idempotent and unknown ids return null', () => {
  const { b } = make();
  const r = b.reserve(req({ estTokens: 50 }));
  const s1 = b.settle(r.handle.id, { inputTokens: 5, outputTokens: 6 });
  assert.strictEqual(s1.tokens, 11);
  assert.deepStrictEqual(b.settle(r.handle, { inputTokens: 999, outputTokens: 999 }), s1);
  assert.strictEqual(b.settle('nope', null), null);
});

test('refusal texts never contain caller text', () => {
  const link = 'link-secret-zzz', agent = 'agent-secret-zzz';
  const cases = [
    make({ isOn: () => false }), make({ getLimits: () => null }), make({ getLimits: () => { throw new Error('boom'); } }),
    make({ getLimits: () => ({ ...BIG, rpm: 0 }) }), make({ getLimits: () => ({ ...BIG, concurrent: 0 }) }),
    make({ getLimits: () => ({ ...BIG, tokensPerDay: 1 }) }), make({ getLimits: () => ({ ...BIG, costPerDay: 0.001 }) }),
  ];
  for (const c of cases) {
    const r = c.b.reserve({ linkId: link, agent, estTokens: 100, estCost: 0.5, paid: true });
    assert.strictEqual(r.ok, false);
    assert.ok(!r.text.includes('zzz') && !r.text.includes(link) && !r.text.includes(agent));
    assert.strictEqual(r.text, REFUSALS[r.code]);
  }
  const bad = make().b.reserve({ linkId: '', agent, estTokens: 100, estCost: 0 });
  assert.strictEqual(bad.text, REFUSALS['bad-estimate']);
  for (const t of Object.values(REFUSALS)) assert.ok(!/link-|agent-/.test(t));
});


test('a restart sweep never settles a live process\'s open reservation', () => {
  const alive = { v: true };
  const { b: a, opts } = make({ pid: 111, isAlive: () => alive.v, getLimits: () => ({ ...BIG, concurrent: 1 }) });
  const r = a.reserve(req({ estTokens: 700, estCost: 0.7, paid: true }));
  assert.ok(r.ok);
  const b = createBudget({ ...opts, pid: 222, isAlive: () => alive.v });
  const u = b.usage('link-a');
  assert.strictEqual(u.open, 1);   // A's row survives B's open
  assert.strictEqual(b.reserve(req()).code, 'concurrent');   // and B's concurrent count sees it
  assert.strictEqual(a.settle(r.handle, { inputTokens: 5, outputTokens: 5, costUsd: 0.01 }).costSource, 'reported');
  // the same file, a third instance, once A's process is gone: its still-open row is swept
  const { b: a2, opts: o2 } = make({ pid: 111, isAlive: () => true });
  const r2 = a2.reserve(req({ estTokens: 300, estCost: 0.3, paid: true }));
  assert.ok(r2.ok);
  alive.v = false;
  const c = createBudget({ ...o2, pid: 333, isAlive: () => false });
  const u2 = c.usage('link-a');
  assert.strictEqual(u2.open, 0);
  assert.strictEqual(u2.tokens, 300);
  assert.deepStrictEqual(c.settle(r2.handle, { inputTokens: 1, outputTokens: 1 }), { tokens: 300, cost: 0.3, costSource: 'restart' });
});

test('EPERM from the default liveness check counts as alive; a null pid (old row) is swept; an old table is migrated', () => {
  const Database = require('better-sqlite3');
  const dir = tmp();
  const file = path.join(dir, 'old.db');
  const old = new Database(file);
  old.exec(`CREATE TABLE reservations (
    id TEXT PRIMARY KEY, link_id TEXT NOT NULL, agent TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER,
    day TEXT NOT NULL, est_tokens INTEGER NOT NULL, est_cost REAL NOT NULL, paid INTEGER NOT NULL, tokens INTEGER, cost REAL,
    cost_source TEXT, model TEXT, gpu_ms INTEGER, bytes INTEGER, boot TEXT NOT NULL)`);
  const t = Date.parse('2026-06-15T12:00:00');
  old.prepare(`INSERT INTO reservations (id, link_id, agent, state, created_at, day, est_tokens, est_cost, paid, boot) VALUES ('old1', 'link-a', 'agent-a', 'open', ?, ?, 400, 0.4, 1, 'oldboot')`)
    .run(t, require(path.join(inst.lib, 'ledger')).localDay(t));
  old.close();
  const { b } = make({ file });
  const u = b.usage('link-a');
  assert.strictEqual(u.open, 0);
  assert.strictEqual(u.tokens, 400);
  assert.ok(b.reserve(req()).ok);   // the new columns exist
  const e = Object.assign(new Error('x'), { code: 'EPERM' });
  const orig = process.kill;
  process.kill = () => { throw e; };
  try {
    const x = make({ pid: 1 });
    const r = x.b.reserve(req());
    const y = createBudget({ ...x.opts, pid: 2 });
    assert.strictEqual(y.usage('link-a').open, 1);   // EPERM = alive
    process.kill = () => { throw Object.assign(new Error('y'), { code: 'ESRCH' }); };
    const z = createBudget({ ...x.opts, pid: 3 });
    assert.strictEqual(z.usage('link-a').open, 0);   // ESRCH = gone
    assert.ok(r.ok);
  } finally { process.kill = orig; }
});

test('settle never books less than it can prove', () => {
  const settleWith = (usage, over = {}) => {
    const { b } = make();
    const r = b.reserve(req({ model: 'anthropic/claude-sonnet-4', estTokens: 900, estCost: 0.9, paid: true, ...over }));
    return b.settle(r.handle, usage);
  };
  const RES = { tokens: 900, cost: 0.9, costSource: 'reserved' };
  assert.deepStrictEqual(settleWith({ inputTokens: 50 }), RES);   // only one side
  assert.deepStrictEqual(settleWith({ outputTokens: 50 }), RES);
  assert.deepStrictEqual(settleWith({ inputTokens: -5, outputTokens: -5 }), RES);   // negative = absent
  assert.deepStrictEqual(settleWith({ inputTokens: 0, outputTokens: 0 }), RES);
  assert.deepStrictEqual(settleWith({ inputTokens: NaN, outputTokens: 7 }), RES);
  const rep = settleWith({ costUsd: 0.02 });
  assert.deepStrictEqual(rep, { tokens: 900, cost: 0.02, costSource: 'reported' });
  assert.deepStrictEqual(settleWith({ costUsd: 0.02, inputTokens: 3 }), { tokens: 900, cost: 0.02, costSource: 'reported' });
  assert.deepStrictEqual(settleWith({ costUsd: 0.02, inputTokens: 3, outputTokens: 4 }), { tokens: 7, cost: 0.02, costSource: 'reported' });
  assert.deepStrictEqual(settleWith({ costUsd: -1 }), RES);
  // cache and price factor
  const base = settleWith({ inputTokens: 1e6, outputTokens: 0 });
  assert.strictEqual(base.costSource, 'estimated');
  assert.ok(Math.abs(base.cost - 3) < 1e-9);
  const cw = settleWith({ inputTokens: 1e6, outputTokens: 0, cacheWrite: 1e6 });
  assert.ok(Math.abs(cw.cost - 3 * 1.25) < 1e-9);
  const cr = settleWith({ inputTokens: 1e6, outputTokens: 0, cacheRead: 1e6 });
  assert.ok(Math.abs(cr.cost - 0.3) < 1e-9);
  assert.ok(Math.abs(settleWith({ inputTokens: 1e6, outputTokens: 0, priceFactor: 2 }).cost - 6) < 1e-9);
  assert.ok(Math.abs(settleWith({ inputTokens: 1e6, outputTokens: 0, priceFactor: 0 }).cost - 3) < 1e-9);   // not > 0: ignored
  // unknown price: worst case, factor only above 1
  const w = settleWith({ inputTokens: 1e6, outputTokens: 0, priceFactor: 0.5 }, { model: 'mystery/x' });
  assert.strictEqual(w.costSource, 'worst-case');
  assert.ok(Math.abs(w.cost - WORST_PRICE[0]) < 1e-9);
  assert.ok(Math.abs(settleWith({ inputTokens: 1e6, outputTokens: 0, priceFactor: 2 }, { model: 'mystery/x' }).cost - 2 * WORST_PRICE[0]) < 1e-9);
  // provider not paid: 0 estimated
  const free = make();
  const fr = free.b.reserve(req({ estTokens: 50 }));
  assert.deepStrictEqual(free.b.settle(fr.handle, { inputTokens: 10, outputTokens: 5 }), { tokens: 15, cost: 0, costSource: 'estimated' });
});

test('the provider is the one the call really uses; a paid request with a zero estimate is still checked', () => {
  const e = estimate({ model: 'claude-opus-4', inputTokens: 1e6, maxOutputTokens: 1e6 });
  assert.strictEqual(e.paid, true);
  assert.ok(Math.abs(e.estCost - 90) < 1e-9);
  assert.strictEqual(estimate({ model: 'gpt-5', inputTokens: 10, maxOutputTokens: 10 }).paid, true);
  assert.strictEqual(estimate({ model: 'claude-sdk/claude-opus-4', inputTokens: 10, maxOutputTokens: 10 }).paid, false);
  const over = { cap: 100, start: Date.parse('2026-06-01T00:00:00'), end: Date.parse('2026-07-01T00:00:00'), spentOutsideLinks: 90 };
  const a = make({ getMonthly: () => over });
  assert.strictEqual(a.b.reserve(req({ estCost: 0, paid: true })).code, 'install-reserve');
  assert.strictEqual(a.b.reserve(req({ estCost: 0, paid: false })).ok, true);
  const b = make({ getLimits: () => ({ ...BIG, costPerDay: 0 }) });
  assert.strictEqual(b.b.reserve(req({ estCost: 0, paid: true })).code, 'cost-per-day');
  assert.strictEqual(b.b.reserve(req({ estCost: 0, paid: false })).ok, true);
  const c = make({ getLimits: () => ({ ...BIG, costPerDay: 1 }) });
  assert.strictEqual(c.b.reserve(req({ estCost: 0, paid: true })).ok, true);   // a zero estimate passes a limit above 0
});

test('link limits and agent limits are separate checks', () => {
  const lim = (linkId, agent) => ({ link: { ...BIG, concurrent: 3 }, agent: agent === 'agent-a' ? { concurrent: 1 } : {} });
  const { b } = make({ getLimits: lim });
  assert.ok(b.reserve(req({ agent: 'agent-b' })).ok);
  assert.ok(b.reserve(req({ agent: 'agent-a' })).ok);   // agent-b's open request does not block agent-a's first
  assert.strictEqual(b.reserve(req({ agent: 'agent-a' })).code, 'concurrent');   // agent-a's second
  assert.ok(b.reserve(req({ agent: 'agent-b' })).ok);   // link now at 3
  assert.strictEqual(b.reserve(req({ agent: 'agent-b' })).code, 'concurrent');
  // an agent limit above the link's never lifts the link's
  const c = make({ getLimits: () => ({ link: { ...BIG, costPerDay: 1 }, agent: { costPerDay: 50 } }) });
  assert.strictEqual(c.b.reserve(req({ estCost: 2, paid: true })).code, 'estimate-over-limit');   // one request above the whole day: not "used up"
  assert.ok(c.b.reserve(req({ estCost: 0.5, paid: true })).ok);
  // the agent's own daily limit counts the agent's bookings only
  const d = make({ getLimits: (l, agent) => ({ link: { ...BIG }, agent: agent === 'agent-a' ? { tokensPerDay: 150 } : {} }) });
  assert.ok(d.b.reserve(req({ agent: 'agent-a' })).ok);
  assert.strictEqual(d.b.reserve(req({ agent: 'agent-a' })).code, 'tokens-per-day');
  assert.ok(d.b.reserve(req({ agent: 'agent-b' })).ok);
  assert.ok(d.b.reserve(req({ agent: 'agent-b' })).ok);
});

test('GPU time and bytes are reserved too', () => {
  const MB = 1e6;
  const { b } = make({ getLimits: () => ({ ...BIG, bytesPerDay: 30 * MB, gpuMsPerDay: 1000 }) });
  const r1 = b.reserve(req({ estBytes: 25 * MB, estGpuMs: 400 }));
  assert.ok(r1.ok);
  assert.strictEqual(b.reserve(req({ estBytes: 25 * MB, estGpuMs: 0 })).code, 'bytes-per-day');
  assert.strictEqual(b.reserve(req({ estGpuMs: 700, estBytes: 0 })).code, 'gpu-per-day');
  assert.ok(b.reserve(req({ estBytes: 5 * MB, estGpuMs: 600 })).ok);
  const s = b.settle(r1.handle, { inputTokens: 1, outputTokens: 1 });   // no gpu/bytes reported: the estimates are booked
  assert.ok(s);
  const u = b.usage('link-a');
  assert.strictEqual(u.bytes, 30 * MB);   // the settled 25 MB and the open 5 MB, as the limits see them
  assert.strictEqual(u.gpuMs, 1000);
  // Where GPU time or bytes are limited, an unknown estimate is refused; an explicit 0 is an answer.
  const fresh = make({ getLimits: () => ({ ...BIG, gpuMsPerDay: 1000 }) }).b;
  assert.strictEqual(fresh.reserve(req()).code, 'bad-estimate');
  assert.strictEqual(fresh.reserve(req({ estGpuMs: -1 })).code, 'bad-estimate');
  assert.strictEqual(fresh.reserve(req({ estGpuMs: NaN })).code, 'bad-estimate');
  assert.ok(fresh.reserve(req({ estGpuMs: 0 })).ok);
  assert.ok(make().b.reserve(req()).ok);   // no such limit: no estimate needed
});

test('the owner reserve counts the whole paid month total', () => {
  const m = { cap: 100, start: Date.parse('2026-06-01T00:00:00'), end: Date.parse('2026-07-01T00:00:00'), total: 75, spentOutsideLinks: 0 };
  const { b } = make({ getMonthly: () => m });
  assert.strictEqual(b.reserve(req({ estCost: 6, paid: true })).code, 'install-reserve');
  assert.ok(b.reserve(req({ estCost: 5, paid: true })).ok);   // 75 + 5 = 80
  const n = make({ getMonthly: () => ({ ...m, total: 10, spentOutsideLinks: 76 }) });
  assert.strictEqual(n.b.reserve(req({ estCost: 5, paid: true })).code, 'install-reserve');   // max(10, 76) + 5 > 80
});

test('usage while links are off opens nothing; estTokens is rounded up', () => {
  const { b, file } = make({ isOn: () => false });
  const u = b.usage('link-a', { day: '2026-06-15' });
  assert.deepStrictEqual(u, { day: '2026-06-15', tokens: 0, cost: 0, gpuMs: 0, bytes: 0, open: 0, reservedTokens: 0, reservedCost: 0, requests: 0, off: true });
  assert.strictEqual(fs.existsSync(file), false);
  const on = make();
  assert.ok(on.b.reserve(req({ estTokens: 0.4 })).ok);
  assert.strictEqual(on.b.usage('link-a').reservedTokens, 1);
});

test('a request for a paid model is paid even with a zero estimate and no paid flag', () => {
  const m = { cap: 100, start: Date.parse('2026-06-01T00:00:00'), end: Date.parse('2026-07-01T00:00:00'), total: 80, spentOutsideLinks: 80 };
  const { b } = make({ getMonthly: () => m });
  const r = b.reserve({ linkId: 'link-a', agent: 'agent-a', model: 'openai/gpt-5', estTokens: 100, estCost: 0 });
  assert.strictEqual(r.code, 'install-reserve');
  assert.strictEqual(b.reserve({ linkId: 'link-a', agent: 'agent-a', model: 'local/a', estTokens: 100, estCost: 0 }).ok, true);
});

test('the owner reserve across a month reset: a request of last month settled now plus an open one count together', () => {
  const start = Date.parse('2026-06-01T00:00:00'), end = Date.parse('2026-07-01T00:00:00');
  const clock = { t: start - 5000 };
  const m = { cap: 100, start, end, total: 0, spentOutsideLinks: 0 };
  const { b } = make({ now: () => clock.t, getMonthly: () => m, getReservePct: () => 25, getLimits: () => ({ ...BIG }) });   // line $75
  const old = b.reserve(req({ estCost: 40, paid: true }));   // made before the reset
  clock.t = start + 5000;
  b.settle(old.handle, { inputTokens: 1, outputTokens: 1, costUsd: 40 });
  m.total = 40;   // the ledger row landed in the new month
  assert.ok(b.reserve(req({ estCost: 30, paid: true })).ok);   // 40 + 30 = 70
  assert.strictEqual(b.reserve(req({ estCost: 6, paid: true })).code, 'install-reserve');   // 70 + 6 > 75
});

test('settle: a reported cost with zero tokens keeps the reserved tokens; plan calls book no money; a paid model on an unmarked reservation is paid', () => {
  const { b } = make();
  const r1 = b.reserve(req({ estTokens: 900, estCost: 1, paid: true }));
  assert.deepStrictEqual(b.settle(r1.handle, { costUsd: 0.5, inputTokens: 0, outputTokens: 0 }), { tokens: 900, cost: 0.5, costSource: 'reported' });
  const r2 = b.reserve(req({ model: 'claude-sdk/claude-opus-5-5', estTokens: 100, estCost: 0 }));
  assert.strictEqual(r2.handle.paid, false);
  assert.strictEqual(b.settle(r2.handle, { model: 'claude-sdk/claude-opus-5-5', inputTokens: 10, outputTokens: 10, costUsd: 0.6 }).cost, 0);
  const r3 = b.reserve({ linkId: 'link-a', agent: 'agent-a', estTokens: 100, estCost: 0 });
  const s3 = b.settle(r3.handle, { model: 'openai/gpt-5', inputTokens: 1e6, outputTokens: 0 + 1e5 });
  assert.ok(s3.cost > 2, String(s3.cost));
});

test('cost per day with a zero estimate: refused once the day is at its limit', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, costPerDay: 1 }) });
  const r = b.reserve(req({ estCost: 1, paid: true }));
  b.settle(r.handle, { inputTokens: 1, outputTokens: 1, costUsd: 1 });
  assert.strictEqual(b.reserve(req({ model: 'openai/gpt-5', estCost: 0, paid: undefined })).code, 'cost-per-day');
  assert.ok(b.reserve(req({ model: 'local/a', estCost: 0, paid: undefined })).ok);
});

test('a second process that died while this one runs never holds a slot: reserve sweeps it (pid and start time)', () => {
  const alive = { v: true };
  const { b: a, opts } = make({ pid: 4242, getLimits: () => ({ ...BIG, concurrent: 1 }) });
  assert.ok(a.reserve(req()).ok);
  const b = createBudget({ ...opts, pid: process.pid, isAlive: () => alive.v });
  assert.strictEqual(b.reserve(req()).code, 'concurrent');   // the other process is alive: its slot holds
  alive.v = false;                                              // it died while this one runs
  assert.ok(b.reserve(req()).ok);
  const u = b.usage('link-a');
  assert.strictEqual(u.requests, 2);
});

test('closeLink books every open request of the link at its reservation and frees its slots; other links untouched', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, concurrent: 1 }) });
  assert.ok(b.reserve(req({ estTokens: 300, estCost: 0.3, paid: true })).ok);
  assert.ok(b.reserve(req({ linkId: 'link-b', estTokens: 50 })).ok);
  assert.strictEqual(b.closeLink('link-a'), 1);
  const u = b.usage('link-a');
  assert.strictEqual(u.open, 0); assert.strictEqual(u.tokens, 300); assert.strictEqual(u.cost, 0.3);
  assert.strictEqual(b.usage('link-b').open, 1);
  assert.strictEqual(make({ isOn: () => false }).b.closeLink('link-a'), 0);
});

test('one request estimated above the whole daily cost limit: estimate-over-limit with both amounts, not "used up"', () => {
  const { overLimitReason, parseOverLimit, overLimitWords } = require(path.join(inst.lib, 'net', 'budget'));
  const e = estimate({ model: 'openai/model-without-a-price', inputTokens: 30001, maxOutputTokens: 16000 });
  assert.ok(e.estCost > 1, 'the premise: ' + e.estCost);
  const a = make({ getLimits: () => ({ ...BIG, costPerDay: 1 }) });
  const r = a.b.reserve(req({ model: 'openai/model-without-a-price', estTokens: e.estTokens, estCost: e.estCost, paid: e.paid }));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'estimate-over-limit');
  assert.strictEqual(r.estimate, e.estCost);
  assert.strictEqual(r.limit, 1);
  assert.ok(REFUSALS['estimate-over-limit'] && REFUSALS['estimate-over-limit'] !== REFUSALS['cost-per-day']);
  assert.strictEqual(a.b.usage('link-a').requests, 0, 'nothing booked');
  // the same request under a limit that holds it
  const b = make({ getLimits: () => ({ ...BIG, costPerDay: 5 }) });
  assert.strictEqual(b.b.reserve(req({ model: 'openai/model-without-a-price', estTokens: e.estTokens, estCost: e.estCost, paid: e.paid })).ok, true);
  // a priced cheap model passes the default limit
  const cheap = estimate({ model: 'openai/gpt-5-mini', inputTokens: 30001, maxOutputTokens: 16000 });
  const c = make({ getLimits: () => ({ ...BIG, costPerDay: DEFAULT_LIMITS.costPerDay }) });
  assert.strictEqual(c.b.reserve(req({ model: 'openai/gpt-5-mini', estTokens: cheap.estTokens, estCost: cheap.estCost, paid: cheap.paid })).ok, cheap.estCost <= DEFAULT_LIMITS.costPerDay);
  assert.ok(cheap.estCost <= DEFAULT_LIMITS.costPerDay, 'a priced cheap model fits the default day: ' + cheap.estCost);
  // spent near the limit, small estimate: still the day that is used up
  const d = make({ getLimits: () => ({ ...BIG, costPerDay: 1 }) });
  const s = d.b.reserve(req({ estCost: 0.9, paid: true }));
  d.b.settle(s.handle, { inputTokens: 1, outputTokens: 1, costUsd: 0.9 });
  assert.strictEqual(d.b.reserve(req({ estCost: 0.2, paid: true })).code, 'cost-per-day');
  // the reason that travels, and the words of both sides
  assert.strictEqual(overLimitReason(e.estCost, 1), `budget_estimate-over-limit_${Math.round(e.estCost * 100)}_100`);
  assert.strictEqual(overLimitReason(1.001, 1), 'budget_estimate-over-limit_101_100', 'never reads as equal to the limit');
  assert.deepStrictEqual(parseOverLimit('budget_estimate-over-limit_188_100'), { estimate: 1.88, limit: 1, model: false });
  assert.deepStrictEqual(parseOverLimit('budget_estimate-over-limit_188_100_model'), { estimate: 1.88, limit: 1, model: true });
  assert.strictEqual(parseOverLimit('budget_cost-per-day'), null);
  assert.ok(overLimitReason(1e9, 1).length <= 64);
  assert.strictEqual(overLimitWords({ estimate: 1.88, limit: 1 }), "One request to this agent is estimated at $1.88, more than this link's daily limit of $1.00; the other install's owner can raise the limit.");
  assert.match(overLimitWords({ estimate: 1.88, limit: 1, model: true }), /^One request to this model is/);
});

test('gemini 4 and 3.8 prices: each row matched by its own prefix, the worst-case price unchanged, the default day fits a neon reserve', () => {
  const { priceFor, WORST_PRICE: WP } = require(path.join(inst.lib, 'ledger'));
  for (const [id, p] of [['gemini-4-argon', [4, 20]], ['gemini-4-carbon', [4, 20]], ['gemini-4-hydrogen', [1.5, 7.5]], ['gemini-4-neon', [3, 15]], ['gemini-3.8-flash', [1.5, 7.5]]]) {
    assert.deepStrictEqual(priceFor('google/' + id), p, id);
  }
  assert.deepStrictEqual(priceFor('google/gemini-2.5-flash'), [0.3, 2.5], 'the older rows are untouched');
  assert.deepStrictEqual(WP, [20, 80], 'the worst-case price is still the table max (o3-pro)');
  assert.deepStrictEqual(WORST_PRICE, WP);
  const e = estimate({ model: 'google/gemini-4-neon', inputTokens: 30000, maxOutputTokens: 16000 });
  assert.ok(Math.abs(e.estCost - (30000 * 3 / 1e6 + 16000 * 15 / 1e6)) < 1e-9, 'estimate ' + e.estCost);
  assert.ok(e.estCost <= DEFAULT_LIMITS.costPerDay, 'fits the default day: ' + e.estCost);
  const c = make({ getLimits: () => ({ ...BIG, costPerDay: DEFAULT_LIMITS.costPerDay }) });
  assert.strictEqual(c.b.reserve(req({ model: 'google/gemini-4-neon', estTokens: e.estTokens, estCost: e.estCost, paid: e.paid })).ok, true);
});

test('release books nothing for a request that never started and leaves the rate alone; settle with zeros still books the reservation', () => {
  const { b } = make({ getLimits: () => ({ ...BIG, rpm: 2, tokensPerDay: 1000 }) });
  const r1 = b.reserve(req({ estTokens: 600, estCost: 0.5, paid: true, estGpuMs: 5, estBytes: 7 }));
  assert.deepStrictEqual(b.release(r1.handle), { tokens: 0, cost: 0, costSource: 'released' });
  assert.deepStrictEqual(b.release(r1.handle), { tokens: 0, cost: 0, costSource: 'released' });   // once only
  assert.deepStrictEqual(b.settle(r1.handle, { inputTokens: 9, outputTokens: 9 }), { tokens: 0, cost: 0, costSource: 'released' });
  const u = b.usage('link-a');
  assert.strictEqual(u.tokens, 0); assert.strictEqual(u.cost, 0); assert.strictEqual(u.gpuMs, 0); assert.strictEqual(u.bytes, 0); assert.strictEqual(u.requests, 0);
  const r2 = b.reserve(req({ estTokens: 600 }));
  assert.ok(r2.ok);   // a released request is not a request for the rate (rpm 2)
  assert.deepStrictEqual(b.settle(r2.handle, { inputTokens: 0, outputTokens: 0, costUsd: 0 }), { tokens: 600, cost: 0, costSource: 'reserved' });   // zeros are no report: the reservation
  assert.ok(b.reserve(req({ estTokens: 300 })).ok);
  assert.strictEqual(b.reserve(req({ estTokens: 1 })).code, 'rate');
  assert.strictEqual(b.release('nope'), null);
});

test('zero input tokens are no report of the input side: the reservation is booked', () => {
  const { b } = make();
  const r = b.reserve(req({ estTokens: 116000, estCost: 2, paid: true }));
  assert.deepStrictEqual(b.settle(r.handle, { model: 'openai/gpt-5', inputTokens: 0, outputTokens: 20 }), { tokens: 116000, cost: 2, costSource: 'reserved' });
});

test('closeLink still closes open requests after links were switched off; with links off and no file it creates nothing', () => {
  const on = { v: true };
  const { b, file } = make({ isOn: () => on.v });
  assert.ok(b.reserve(req({ estTokens: 10 })).ok);
  on.v = false;
  assert.strictEqual(b.closeLink('link-a'), 1);
  on.v = true;
  assert.strictEqual(b.usage('link-a').open, 0);
  const off = make({ isOn: () => false });
  assert.strictEqual(off.b.closeLink('link-a'), 0);
  assert.strictEqual(fs.existsSync(off.file), false);
  assert.ok(fs.existsSync(file));
});

test('a reported cost of 0 with zero tokens on a paid reservation books the reservation, money included', () => {
  const { b } = make();
  const r = b.reserve(req({ estTokens: 600, estCost: 0.5, paid: true }));
  assert.deepStrictEqual(b.settle(r.handle, { inputTokens: 0, outputTokens: 0, costUsd: 0 }), { tokens: 600, cost: 0.5, costSource: 'reserved' });
  const r2 = b.reserve(req({ estTokens: 600, estCost: 0.5, paid: true }));
  assert.deepStrictEqual(b.settle(r2.handle, { inputTokens: 100, outputTokens: 20, costUsd: 0 }), { tokens: 120, cost: 0, costSource: 'reported' });   // tokens with a free price: believed
});

test('transfer reservations (agent _files) skip the rpm and concurrent checks beside an open model chat reservation; bytesPerDay still refuses', () => {
  // a share with concurrent 1: the serving side holds the chat reservation (agent _model) and then books the result upload
  const { b } = make({ getLimits: () => ({ ...BIG, concurrent: 1, rpm: 1, bytesPerDay: 100000 }) });
  const chat = b.reserve(req({ agent: '_model', estBytes: 0 }));
  assert.strictEqual(chat.ok, true);
  const up = b.reserve(req({ agent: '_files', estTokens: 1, estBytes: 60000 }));
  assert.strictEqual(up.ok, true, 'the result transfer is allowed while the chat reservation is open');
  const up2 = b.reserve(req({ agent: '_files', estTokens: 1, estBytes: 60000 }));
  assert.strictEqual(up2.ok, false);
  assert.strictEqual(up2.code, 'bytes-per-day');   // the byte limit still applies
  assert.strictEqual(b.reserve(req()).ok, false);   // an ordinary agent request is still held by concurrent 1
});
