'use strict';
// The component watch with parts missing: a daily check asks the registries only for what is installed here. Built the way
// test/component-watch.test.js builds it: a temp stateFile, a recording fetchJson, injected codexInstalled / claudeInstalled /
// localStatus and the quiet-hub deps, so nothing reads this install's data/ or the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createComponentWatch, URLS } = require('../lib/component-watch');

const NOW = Date.parse('2026-11-19T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ni-')), 'component-watch.json');
const npmDoc = (map) => ({ time: { created: ago(9999), modified: ago(1), ...map } });
const CODEX_DOC = npmDoc({ '0.156.1': ago(500), '0.166.0': ago(30), '0.170.0': ago(3) });

// The quiet-hub and Claude client dependencies, as in test/component-watch.test.js.
const QUIET_DEPS = {
  activeAgents: () => [], researchBusy: () => false, signInBusy: () => false, restartBlocked: () => false,
  clientUpdateRestart: () => 'off', publish: () => {},
  clientStaging: { readReady: () => null, stageClient: async () => ({ ok: false, skipped: true }) },
};

// A watch whose fetchJson records every address asked for; `over` replaces individual deps.
function make(over = {}) {
  const calls = { fetched: [], updates: [] };
  const deps = {
    stateFile: over.stateFile || tmpState(),
    now: () => NOW,
    fetchJson: async (url) => {
      calls.fetched.push(url);
      if (url === URLS.codex) return CODEX_DOC;
      if (url === URLS['llama-swap']) return { tag_name: 'v200' };
      if (url === URLS['llama.cpp']) return [{ tag_name: 'b6200' }];
      return null;
    },
    setting: () => ({ codex: 'auto' }),
    codexInstalled: () => '0.156.1',
    codexInUse: () => false,
    codexManaged: () => true,
    updateCodex: async (o) => { calls.updates.push(o); return { ok: false, from: '0.156.1', to: null, error: 'not in this test' }; },
    discover: async () => null,
    codexModels: () => [],
    claudeInstalled: () => '1.0.0',
    claudeOffered: () => null,
    localStatus: async () => null,
    setTimer: () => null,
    clearTimer: () => {},
    log: () => {},
    ...QUIET_DEPS,
    ...over,
  };
  return { w: createComponentWatch(deps), calls };
}

test('Codex not installed (codexInstalled null): no Codex address is asked, the Claude one still is', async () => {
  const { w, calls } = make({ codexInstalled: () => null });
  const items = await w.check({ reason: 'daily' });
  assert.equal(calls.fetched.includes(URLS.codex), false, 'the Codex registry is not asked for a Codex that is not here');
  assert.equal(calls.fetched.includes(URLS.claude), true);
  assert.equal(items.find(i => i.id === 'codex'), undefined);
  assert.deepEqual(calls.updates, []);
});

test('no llama-swap and no llama.cpp (localStatus reports none): neither address is asked', async () => {
  const none = make({ localStatus: async () => null });
  const i0 = await none.w.check({ reason: 'daily' });
  assert.equal(none.calls.fetched.includes(URLS['llama-swap']), false);
  assert.equal(none.calls.fetched.includes(URLS['llama.cpp']), false);
  assert.equal(i0.some(i => i.id === 'llama-swap' || i.id === 'llama.cpp'), false);

  const empty = make({ localStatus: async () => ({ detect: { llamaSwap: { path: null }, llamaServer: { path: null } } }) });
  const i1 = await empty.w.check({ reason: 'daily' });
  assert.equal(empty.calls.fetched.includes(URLS['llama-swap']), false);
  assert.equal(empty.calls.fetched.includes(URLS['llama.cpp']), false);
  assert.equal(i1.some(i => i.id === 'llama-swap' || i.id === 'llama.cpp'), false);
});

test('Codex installed: its address is asked, with the version of what is here', async () => {
  const { w, calls } = make({ codexInstalled: () => '0.156.1' });
  await w.check({ reason: 'daily' });
  assert.equal(calls.fetched.includes(URLS.codex), true);
  const c = (await w.check({ reason: 'daily' })).find(i => i.id === 'codex');
  assert.equal(c.installed, '0.156.1');
  assert.equal(c.latest, '0.170.0');
});

test('engines that are there: their addresses are asked, and a PATH llama-server is not the hub build', async () => {
  const both = make({ localStatus: async () => ({ llamaSwap: { path: '/x/llama-swap', version: 'v123', pinned: 'v123' }, llamaServer: { path: '/x/llama-server', source: 'hub build', version: 'b6123' } }) });
  const items = await both.w.check({ reason: 'daily' });
  assert.equal(both.calls.fetched.includes(URLS['llama-swap']), true);
  assert.equal(both.calls.fetched.includes(URLS['llama.cpp']), true);
  assert.equal(items.find(i => i.id === 'llama-swap').latest, 'v200');
  assert.equal(items.find(i => i.id === 'llama.cpp').latest, 'b6200');

  const pathSrv = make({ localStatus: async () => ({ llamaSwap: { path: null }, llamaServer: { path: '/usr/bin/llama-server', source: 'PATH', version: 'b1' } }) });
  await pathSrv.w.check({ reason: 'daily' });
  assert.equal(pathSrv.calls.fetched.includes(URLS['llama.cpp']), false);
  assert.equal(pathSrv.calls.fetched.includes(URLS['llama-swap']), false);
});
