'use strict';
// Pictures for a person with "Full control of their own agents": a picture is a paid call that is checked against the person's own
// monthly limit before it is sent, and booked after it (lib/image-gen, lib/ledger picture prices). All dependencies are injected: no
// accounts file, no agents file, no ledger file, no network.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createImageGen } = require('../lib/image-gen');
const ledger = require('../lib/ledger');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f6d0000000049454e44ae426082', 'hex');
const FLASH = 'google/gemini-3.1-flash-image';

function rig({ person = 'sam', refusal = null, limit = 5, spent = 0, settings = {}, gate = null, hold = null, fail = false } = {}) {
  const calls = []; const rows = []; const held = new Map();
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (hold) await hold;
    if (fail) return { ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) };
    if (url.includes('generativelanguage')) return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }) };
    return { ok: true, status: 200, json: async () => ({ data: [{ b64_json: PNG.toString('base64') }] }) };
  };
  const state = { spent, refusal };
  const gen = createImageGen({
    fetchImpl, getProviderKey: () => 'k', getSetting: (k) => settings[k], spendRefusal: () => gate,
    personOf: (a) => (a.startsWith('sam_') ? person : null),
    personRefusal: (a, m) => (typeof state.refusal === 'function' ? state.refusal(a, m) : state.refusal),
    personBudget: () => ({ limitUsd: limit, spentUsd: state.spent + [...held.values()].reduce((a, b) => a + b, 0) }),
    reserve: (k, a, usd) => held.set(k, usd), release: (k) => held.delete(k),
    priceOf: (m) => ledger.pictureCost(m),
    book: (rec) => { rows.push(rec); state.spent += Number(rec.costUsd) || 0; },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-own-'));
  const go = (agent = 'sam_a', o = {}) => gen.generate({ agentName: agent, root, prompt: 'a garden', ...o });
  return { gen, calls, rows, root, go, state };
}

test('not ticked: refused with the sentence, nothing sent, nothing booked', async () => {
  const r = rig({ refusal: 'That model costs money for each use, and an admin has not allowed it for you.' });
  await assert.rejects(r.go(), /an admin has not allowed it for you/);
  assert.strictEqual(r.calls.length, 0); assert.strictEqual(r.rows.length, 0);
});

test('ticked and under the limit: sent, and booked once at the table price as worst-case', async () => {
  const r = rig({ limit: 5, spent: 1 });
  const out = await r.go();
  assert.strictEqual(r.calls.length, 1); assert.strictEqual(out.model, 'gemini-3.1-flash-image');
  assert.strictEqual(r.rows.length, 1);
  assert.deepStrictEqual({ agent: r.rows[0].agent, model: r.rows[0].model, costUsd: r.rows[0].costUsd, costSource: r.rows[0].costSource, ok: r.rows[0].ok }, { agent: 'sam_a', model: FLASH, costUsd: 0.07, costSource: 'worst-case', ok: true });
  const best = await r.go('sam_a', { quality: 'best' });
  assert.strictEqual(best.model, 'gemini-3-pro-image'); assert.strictEqual(r.rows[1].costUsd, 0.14);
});

test('at the limit: refused, nothing sent', async () => {
  const r = rig({ limit: 2, spent: 2 });
  await assert.rejects(r.go(), /monthly limit of \$2\.00/);
  assert.strictEqual(r.calls.length, 0); assert.strictEqual(r.rows.length, 0);
});

test('a limit that cannot be read: refused', async () => {
  const r = rig();
  r.state.spent = NaN;
  await assert.rejects(r.go(), /could not read what you have spent/);
  assert.strictEqual(r.calls.length, 0);
});

test('two pictures at the same time near the limit: only one is sent', async () => {
  let release; const hold = new Promise((res) => { release = res; });
  const r = rig({ limit: 1, spent: 0.92, hold });
  const a = r.go(); const b = r.go('sam_b');
  const res = await Promise.allSettled([b.catch((e) => { throw e; }), (async () => { await new Promise((x) => setTimeout(x, 10)); release(); return a; })()]);
  const done = res.filter((x) => x.status === 'fulfilled').length; const refused = res.filter((x) => x.status === 'rejected');
  assert.strictEqual(done, 1); assert.strictEqual(refused.length, 1);
  assert.match(String(refused[0].reason.message), /monthly limit/);
  assert.strictEqual(r.calls.length, 1); assert.strictEqual(r.rows.length, 1);
});

test('a picture that costs more than what is left is refused before it is sent', async () => {
  const r = rig({ limit: 1, spent: 0.99 });
  await assert.rejects(r.go(), /could go over your monthly limit of \$1\.00/);
  assert.strictEqual(r.calls.length, 0); assert.strictEqual(r.rows.length, 0);
});

test('the reservation is let go after a picture: the next one is judged on what was booked', async () => {
  const r = rig({ limit: 1, spent: 0.5 });
  await r.go(); await r.go();   // 0.5 -> 0.57 -> 0.64: both under 1.00
  assert.strictEqual(r.calls.length, 2); assert.strictEqual(r.rows.length, 2);
});

test('a model with no table price (OpenAI defaults, a model set by the owner) is refused', async () => {
  const r = rig();
  await assert.rejects(r.go('sam_a', { provider: 'openai' }), /price of that picture model is not known/);
  const r2 = rig({ settings: { imageModels: { google: { fast: 'gemini-9-new-image' } } } });
  await assert.rejects(r2.go(), /price of that picture model is not known/);
  assert.strictEqual(r.calls.length + r2.calls.length, 0); assert.strictEqual(r.rows.length + r2.rows.length, 0);
});

test('a failed call the vendor may bill is booked too (ok false) and the money is let go', async () => {
  const r = rig({ limit: 1, spent: 0, fail: true });
  await assert.rejects(r.go(), /refused \(500\)/);
  assert.strictEqual(r.rows.length, 1); assert.strictEqual(r.rows[0].ok, false); assert.strictEqual(r.rows[0].costUsd, 0.07);
  r.state.spent = 0.9; r.rows.length = 0;   // not stuck on a reservation: the next one is judged on the booked spend only
  await assert.rejects(r.go(), /refused \(500\)/);
  assert.strictEqual(r.calls.length, 2);
});

test('an agent without such a person: sent as before, no ledger row, no price needed', async () => {
  const r = rig();
  const out = await r.go('other_a'); await r.go('other_a', { provider: 'openai' });
  assert.strictEqual(out.provider, 'google'); assert.strictEqual(r.calls.length, 2); assert.strictEqual(r.rows.length, 0);
  const g = rig({ gate: 'Your monthly pay-per-use cap of $10.00 is used up.' });
  await assert.rejects(g.go('other_a'), /cap of \$10\.00/);   // the install's own cap still applies, as before
  assert.strictEqual(g.calls.length, 0);
});

test('local pictures stay free: no price, no booking, not even asked', async () => {
  const r = rig({ refusal: 'never asked' });
  await assert.rejects(r.go('sam_a', { provider: 'local' }), /picture model is set up|reference/);
  assert.strictEqual(r.rows.length, 0);
});

test('ledger: a picture model counts as priced; text prices are unchanged', () => {
  assert.strictEqual(ledger.pricedModel(FLASH), true);
  assert.strictEqual(ledger.pricedModel('openai/gpt-image-2'), false);
  assert.strictEqual(ledger.priceFor(FLASH), null);   // priceFor itself is not touched
  assert.deepStrictEqual(ledger.priceFor('openai/gpt-5'), [1.25, 10]);
  assert.strictEqual(ledger.pricedModel('openai/gpt-5'), true);
  assert.strictEqual(ledger.pictureCost('google/gemini-3-pro-image'), 0.14);
  assert.strictEqual(ledger.pictureCost('google/gemini-3-pro-image-x'), null);
});
