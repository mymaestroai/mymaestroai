'use strict';
// The lead's clear-space tool (lib/disk-space-tool, wired in lib/sdk-chat.js next to local_model): offered exactly when change_setting is
// (the lead, depth 0, a turn a person typed) and only for an admin; list is plain text and needs no card; remove / empty_removed always ask
// on a fixed card (rows Remove, Total, Asked by); too long a list is refused, never cut; Confirm removes through a stub disk-space; Cancel
// removes nothing. Runs against a throwaway install copy and a stub disk-space: no real scan, nothing real is removed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('dstool-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const dsTool = L('disk-space-tool');
const sdk = L('sdk-chat');
const temporal = L('temporal-workers');
const auth = L('auth').getAuth();
const S = sdk.__settingsTool;

const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'harbor', model: 'openai/gpt-5.6', display: 'Harbor', category: 'specialist' },
]));

const mk = (id, category, p, bytes, ageDays = 3) => ({ id, category, label: category, path: p, bytes, ageDays, mtimeMs: 0 });
function stub(items, notSafe = []) {
  const calls = { remove: [], emptyRemoved: [], scan: 0 };
  const ds = {
    calls, items,
    scan() {
      calls.scan++;
      const cats = [...new Set(ds.items.map((i) => i.category))].map((c) => ({ category: c, label: `Label of ${c}`, bytes: ds.items.filter((i) => i.category === c).reduce((s, i) => s + i.bytes, 0), items: ds.items.filter((i) => i.category === c) }));
      return { items: ds.items, categories: cats, notSafe, totals: { safeBytes: ds.items.reduce((s, i) => s + i.bytes, 0) }, approx: false };
    },
    remove(ids, by) { calls.remove.push({ ids, by }); return { removed: ids.map((id) => ({ id })), failed: [], freedBytes: 4242000000 }; },
    emptyRemoved(by) { calls.emptyRemoved.push(by); return { removed: ds.items.map((i) => ({ id: i.id })), failed: [], freedBytes: 1000 }; },
  };
  return ds;
}
const ITEMS = [
  mk('aaaa1111aaaa1111', 'models-removed', '/m/models/.removed/old.gguf', 3e9, 9.4),
  mk('bbbb2222bbbb2222', 'temp', '/tmp/hub-leftover', 5e6, 2),
  mk('cccc3333cccc3333', 'job-logs', '/d/jobs/j1', 1500, 20),
];

let n = 0;
function turn(over = {}) { return { turnId: `ds-t${++n}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over }; }
async function run(args, { ds = stub(ITEMS), t = turn(), answer = 'Confirm', stillOffered = () => true } = {}) {
  const cards = [];
  const tool = dsTool.createDiskSpaceTool({ diskSpace: () => ds });
  const ctx = { agentName: 'maestro', turn: t, stillOffered, ask: async (a) => { cards.push(a); return typeof answer === 'function' ? answer(a) : answer; } };
  const withReason = args && args.action !== 'list' && !('reason' in args) ? { ...args, reason: 'the disk is nearly full' } : args;
  return { out: await tool.run(withReason, ctx), cards, ds };
}
const row = (card, l) => (card.change.details.find((d) => d.label === l) || {}).value;

// ── offered ───────────────────────────────────────────────────────────────────────────────────────────
function fakeRes() { return { chunks: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } }; }
function startTurn(agent, over = {}) { const t = { ...turn(over), abortController: new AbortController() }; S.turnRegistry.set(agent, t); return t; }
const fakeSdk = { tool: (name, description, shape, handler, extra) => ({ name, description, shape, handler, extra }), createSdkMcpServer: (o) => o };
const gatewayNames = (agent = 'maestro', depth = 0) => sdk.__forOwner.getWorkspaceTools(agent, fakeRes(), depth, false, null).map((t) => t.name);
const clientNames = async (agent = 'maestro', depth = 0) => (await S.buildHubMcpServer(agent, fakeRes(), fakeSdk, { consultationDepth: depth })).tools.map((t) => t.name);

test('disk_space is offered to the lead in a typed turn on both paths, and never in a consultation, a hub task, a worker or to another agent', async () => {
  startTurn('maestro');
  assert.ok(gatewayNames().includes('disk_space'), 'gateway path');
  assert.ok((await clientNames()).includes('disk_space'), 'Claude client path');
  for (const kind of ['consultation', 'hand_off', 'task', 'alert', 'consult_reply', 'schedule', 'job_notice']) {
    startTurn('maestro', { origin: { kind } });
    assert.ok(!gatewayNames().includes('disk_space'), `${kind}: gateway`);
    assert.ok(!(await clientNames()).includes('disk_space'), `${kind}: client`);
  }
  startTurn('maestro', { personKey: null });
  assert.ok(!gatewayNames().includes('disk_space'), 'no person');
  startTurn('harbor');
  assert.ok(!gatewayNames('harbor').includes('disk_space'), 'not the lead');
  startTurn('maestro');
  assert.ok(!gatewayNames('maestro', 1).includes('disk_space'), 'depth 1 (consulted)');
  const w = temporal.createVirtual({ parent: 'maestro', model: 'openai/gpt-5.6' });
  try {
    startTurn(w.id);
    assert.ok(!gatewayNames(w.id).includes('disk_space'), 'a temporary worker');
  } finally { temporal.releaseVirtual(w.id); }
});

test('the JSON parameters and the zod shape agree; the card kind is registered', () => {
  assert.deepEqual(dsTool.PARAMETERS.properties.action.enum, ['list', 'remove', 'empty_removed']);
  const z = require(path.join(inst.inst, 'node_modules', 'zod'));
  const shape = z.object(dsTool.zodShape(z));
  assert.deepEqual(Object.keys(dsTool.zodShape(z)).sort(), Object.keys(dsTool.PARAMETERS.properties).sort());
  assert.equal(shape.safeParse({ action: 'remove', ids: ['a'], reason: 'x' }).success, true);
  assert.equal(shape.safeParse({ action: 'wipe' }).success, false);
  assert.ok(L('card-reason').KINDS.includes('disk_space'));
  assert.match(fs.readFileSync(path.join(inst.lib, 'ui-card-header.js'), 'utf8'), /HUB_CONFIRM = new Set\([^)]*'disk_space'/);
});

test('a member and an unknown person are refused: no card, nothing removed', async () => {
  for (const personKey of [sam.id, 'no-such-user', null]) {
    for (const args of [{ action: 'list' }, { action: 'remove', ids: ['aaaa1111aaaa1111'] }, { action: 'empty_removed' }]) {
      const r = await run(args, { t: turn({ personKey }) });
      assert.equal(r.cards.length, 0);
      assert.match(r.out, /only an admin/);
      assert.equal(r.ds.calls.scan, 0);
      assert.equal(r.ds.calls.remove.length + r.ds.calls.emptyRemoved.length, 0);
    }
  }
  const tokenTurn = await run({ action: 'remove', ids: ['aaaa1111aaaa1111'] }, { t: turn({ viaToken: true }) });
  assert.match(tokenTurn.out, /API token/);
  assert.equal(tokenTurn.cards.length, 0);
});

// ── list ──────────────────────────────────────────────────────────────────────────────────────────────
test('list: plain text with the categories, items (id, path, size, age), the safe total and the not-safe top 10; no card', async () => {
  const notSafe = Array.from({ length: 12 }, (_, i) => ({ path: `/h/big${i}`, bytes: (12 - i) * 1e9 }));
  const r = await run({ action: 'list' }, { ds: stub(ITEMS, notSafe) });
  assert.equal(r.cards.length, 0);
  assert.doesNotMatch(r.out, /^\s*[{[]/);
  assert.match(r.out, /Label of models-removed: 3\.00 GB in 1 item/);
  assert.match(r.out, /id aaaa1111aaaa1111 {2}\/m\/models\/\.removed\/old\.gguf {2}3\.00 GB {2}9 days old/);
  assert.match(r.out, /id bbbb2222bbbb2222 {2}\/tmp\/hub-leftover {2}5\.0 MB {2}2 days old/);
  assert.match(r.out, /Safe to remove in total: 3\.01 GB/);
  const tail = r.out.split('Large, not safe to remove automatically:')[1];
  assert.ok(tail, 'the not-safe heading');
  assert.equal(tail.trim().split('\n').length, 10, 'top 10 only');
  assert.match(tail, /\/h\/big0 {2}12\.00 GB/);
  assert.doesNotMatch(tail, /big10|big11/);
  assert.doesNotMatch(tail, /\bid\b/, 'no ids on the not-safe list');
  assert.equal(r.ds.calls.remove.length, 0);
});

// ── remove: the card ──────────────────────────────────────────────────────────────────────────────────
test('remove raises a fixed card with Remove (every path with its size, one per line), Total and Asked by; nothing is removed until Confirm', async () => {
  const ids = ['aaaa1111aaaa1111', 'bbbb2222bbbb2222'];
  const r = await run({ action: 'remove', ids }, { answer: 'Cancel' });
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.equal(c.kind, 'disk_space');
  assert.equal(c.fixed, true);
  assert.equal(c.adminOnly, true);
  assert.equal(c.forUser, admin.id);
  assert.equal(c.allow_skip, false);
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  assert.equal(c.reason, 'the disk is nearly full');
  assert.deepEqual(c.change.details.map((d) => d.label), ['Remove', 'Total', 'Asked by']);
  assert.equal(row(c, 'Remove'), '/m/models/.removed/old.gguf (3.00 GB)\n/tmp/hub-leftover (5.0 MB)');
  assert.equal(row(c, 'Total'), '3.00 GB');   // 3,005,000,000 bytes
  assert.equal(row(c, 'Asked by'), 'Owner');
  assert.match(r.out, /did not confirm/);
  assert.equal(r.ds.calls.remove.length, 0, 'Cancel removes nothing');
});

test('Cancel, no answer and a thrown card all remove nothing', async () => {
  for (const answer of ['Cancel', 'NO_ANSWER', () => { throw new Error('closed'); }, 'whatever']) {
    const r = await run({ action: 'remove', ids: ['aaaa1111aaaa1111'] }, { answer });
    assert.match(r.out, /did not confirm/);
    assert.equal(r.ds.calls.remove.length, 0);
  }
});

test('Confirm removes the listed ids as the asking person and tells what was freed', async () => {
  const r = await run({ action: 'remove', ids: ['aaaa1111aaaa1111', 'cccc3333cccc3333', 'aaaa1111aaaa1111'] });
  assert.deepEqual(r.ds.calls.remove, [{ ids: ['aaaa1111aaaa1111', 'cccc3333cccc3333'], by: admin.id }]);
  assert.match(r.out, /Freed 4\.24 GB: removed 2 items\./);
});

test('failures are reported with the path and the reason', async () => {
  const ds = stub(ITEMS);
  ds.remove = (ids) => ({ removed: [{ id: ids[0] }], failed: [{ id: ids[1], path: '/tmp/hub-leftover', why: 'gone or no longer safe' }], freedBytes: 3e9 });
  const r = await run({ action: 'remove', ids: ['aaaa1111aaaa1111', 'bbbb2222bbbb2222'] }, { ds });
  assert.match(r.out, /Freed 3\.00 GB: removed 1 item\./);
  assert.match(r.out, /Could not remove 1: \/tmp\/hub-leftover \(gone or no longer safe\)/);
});

test('an unknown id, no ids and no reason are refused before any card', async () => {
  const a = await run({ action: 'remove', ids: ['aaaa1111aaaa1111', 'ffffffffffffffff'] });
  assert.match(a.out, /"ffffffffffffffff"/);
  assert.equal(a.cards.length, 0);
  const b = await run({ action: 'remove', ids: [] });
  assert.match(b.out, /which items/);
  const c = await run({ action: 'remove', ids: ['aaaa1111aaaa1111'], reason: null });
  assert.match(c.out, /Say why/);
  assert.equal(c.cards.length + b.cards.length, 0);
});

test('too many items for one card row: refused with how many fit, never cut', async () => {
  const many = Array.from({ length: 60 }, (_, i) => mk(`id${String(i).padStart(14, '0')}`, 'temp', `/tmp/hub-${'x'.repeat(40)}-${i}`, 1000 + i));
  const ds = stub(many);
  const r = await run({ action: 'remove', ids: many.map((m) => m.id) }, { ds });
  const m = r.out.match(/^Too many items for one confirmation: pick at most (\d+)\.$/);
  assert.ok(m, r.out);
  const nFit = Number(m[1]);
  assert.ok(nFit > 0 && nFit < 60);
  assert.equal(r.cards.length, 0);
  assert.equal(ds.calls.remove.length, 0);
  // exactly N fit, and N + 1 does not
  const ok = await run({ action: 'remove', ids: many.slice(0, nFit).map((x) => x.id) }, { ds: stub(many), answer: 'Cancel' });
  assert.equal(ok.cards.length, 1);
  assert.ok(row(ok.cards[0], 'Remove').length <= dsTool.ROW_VALUE_MAX);
  assert.equal(row(ok.cards[0], 'Remove').split('\n').length, nFit);
  const over = await run({ action: 'remove', ids: many.slice(0, nFit + 1).map((x) => x.id) }, { ds: stub(many) });
  assert.match(over.out, /Too many items/);
});

test('after Confirm the offer is checked again: a changed turn removes nothing', async () => {
  let offered = true;
  const r = await run({ action: 'remove', ids: ['aaaa1111aaaa1111'] }, { stillOffered: () => offered, answer: () => { offered = false; return 'Confirm'; } });
  assert.match(r.out, /only be cleared in a turn/);
  assert.equal(r.ds.calls.remove.length, 0);
});

// ── empty_removed ─────────────────────────────────────────────────────────────────────────────────────
test('empty_removed: the card lists only the set-aside files; Confirm empties that folder', async () => {
  const r = await run({ action: 'empty_removed' });
  assert.equal(r.cards.length, 1);
  assert.equal(row(r.cards[0], 'Remove'), '/m/models/.removed/old.gguf (3.00 GB)');
  assert.equal(row(r.cards[0], 'Total'), '3.00 GB');
  // finding 2: Confirm always removes the ids shown on the card, never "everything in the folder"
  assert.deepEqual(r.ds.calls.emptyRemoved, []);
  assert.deepEqual(r.ds.calls.remove, [{ ids: ['aaaa1111aaaa1111'], by: admin.id }]);
  assert.match(r.out, /^Freed 4\.24 GB: removed \d+ items?\./);
});

test('a removal log error from the module is passed on in the reply', async () => {
  const ds = stub(ITEMS);
  ds.remove = (ids) => ({ removed: ids.map((id) => ({ id })), failed: [], freedBytes: 5, logError: 'the removal log could not be written' });
  const r = await run({ action: 'remove', ids: ['bbbb2222bbbb2222'] }, { ds });
  assert.match(r.out, /the removal log could not be written/);
});

test('empty_removed: when the folder holds something new after the card, only what was shown is removed', async () => {
  const ds = stub(ITEMS);
  const r = await run({ action: 'empty_removed' }, { ds, answer: () => { ds.items = [...ITEMS, mk('dddd4444dddd4444', 'models-removed', '/m/models/.removed/new.gguf', 9e9)]; return 'Confirm'; } });
  assert.deepEqual(ds.calls.emptyRemoved, []);
  assert.deepEqual(ds.calls.remove, [{ ids: ['aaaa1111aaaa1111'], by: admin.id }]);
  assert.match(r.out, /Freed/);
});

test('empty_removed with nothing set aside says so and asks nothing', async () => {
  const r = await run({ action: 'empty_removed' }, { ds: stub([ITEMS[1]]) });
  assert.match(r.out, /empty/);
  assert.equal(r.cards.length, 0);
});

test('a failure with a holding folder says where it is kept', async () => {
  const ds = stub(ITEMS);
  ds.remove = (ids) => ({ removed: [], failed: [{ id: ids[0], path: '/tmp/hub-x', why: 'changed since you confirmed it', holding: '/tmp/.mm-clear-abc' }], freedBytes: 0 });
  const r = await run({ action: 'remove', ids: ['aaaa1111aaaa1111'] }, { ds });
  assert.match(r.out, /\/tmp\/hub-x \(changed since you confirmed it, kept in \/tmp\/\.mm-clear-abc\)/);
});
