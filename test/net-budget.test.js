'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createBudget, estimate, effectiveLimits, DEFAULT_LIMITS, DEFAULT_RESERVE_PCT, WORST_PRICE, REFUSALS } = require('../lib/net/budget');
const { PRICES } = require('../lib/ledger');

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
  assert.strictEqual(e.paid, false);   // bare claude* is the plan
  const g = estimate({ model: 'openai/gpt-5', inputTokens: 1e6, maxOutputTokens: 1e6 });
  assert.strictEqual(g.paid, true);
  assert.ok(Math.abs(g.estCost - 11.25) < 1e-9);
});

test('plan and local models cost nothing', () => {
  for (const model of ['claude-sdk/claude-opus-5', 'claude-opus-5', 'codex-cli/gpt-5', 'ollama/llama', 'lmstudio/x', 'local/y']) {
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

test('effectiveLimits: smaller of link and agent, defaults for what the share leaves out', () => {
  const linkA = { limits: { rpm: 10, concurrent: 4, tokensPerDay: 1000, gpuMsPerDay: 500 }, agents: [{ agent: 'agent-a', limits: { rpm: 3, concurrent: 9, bytesPerDay: 77 } }, { agent: 'agent-b' }] };
  const D = { costPerDay: DEFAULT_LIMITS.costPerDay, queueMax: DEFAULT_LIMITS.queueMax, fileMb: DEFAULT_LIMITS.fileMb };
  assert.deepStrictEqual(effectiveLimits(linkA, 'agent-a'), { rpm: 3, concurrent: 4, tokensPerDay: 1000, ...D, gpuMsPerDay: 500, bytesPerDay: 77 });
  assert.deepStrictEqual(effectiveLimits(linkA, 'agent-b'), { rpm: 10, concurrent: 4, tokensPerDay: 1000, ...D, gpuMsPerDay: 500 });
  assert.deepStrictEqual(effectiveLimits({ limits: {}, agents: [] }, 'agent-a'), { ...DEFAULT_LIMITS });
  assert.deepStrictEqual(DEFAULT_LIMITS, { rpm: 6, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25 });
  assert.strictEqual(effectiveLimits(null, 'agent-a'), null);
  assert.deepStrictEqual(effectiveLimits({ limits: { rpm: -1, concurrent: 'x' } }, 'agent-a'), { ...DEFAULT_LIMITS });   // a bad value is never "unlimited"
});

test('only an active link may reserve; an unknown or unreadable state is refused', () => {
  for (const st of ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed', 'something-new', null, undefined]) {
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
  const r = b.reserve(req({ estCost: 0.5, paid: true }));
  b.settle(r.handle, { inputTokens: 10, outputTokens: 10, costUsd: 0.1, gpuMs: 1500, bytes: 10 });
  const u = b.usage('link-a');
  assert.strictEqual(u.cost, 0.1);
  assert.strictEqual(u.gpuMs, 1500);
  assert.strictEqual(u.bytes, 10);
  assert.strictEqual(b.reserve(req()).code, 'gpu-per-day');
  const c = make({ getLimits: () => ({ ...BIG, bytesPerDay: 100 }) });
  const r2 = c.b.reserve(req());
  c.b.settle(r2.handle, { inputTokens: 1, outputTokens: 1, bytes: 100 });
  assert.strictEqual(c.b.reserve(req()).code, 'bytes-per-day');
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
