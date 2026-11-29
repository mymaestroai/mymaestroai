'use strict';
// Web search set-up (lib/search-setup): who needs it, the offer card's state, testing a key with ONE search through that backend
// only, saving it the way the hub already does, the routes' answers, the readiness warning, the lead's brief line, the SearXNG
// port rule and the DuckDuckGo-only line. No network: every fetch is a stub; settings and data live in a throwaway install.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const iso = makeIsolatedInstall('search-setup-');
const L = (p) => require(path.join(iso.lib, p));
const SS = L('search-setup');
const WS = L('web-search');
const settings = L('settings');
const { createReadiness } = L('readiness');
const R = L('ui-review.js');

const KEY = 'test-key-0000000000';
const HOUR = 3600 * 1000;

const noNet = async () => { throw new Error('no network in this test'); };
/** A fetch stub keyed on the host; records every call. answer(host, init) -> JSON | { __status, body } | Error */
function stubFetch(answer) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ host: u.hostname, init });
    const v = answer(u.hostname, init);
    if (v instanceof Error) throw v;
    if (v && v.__status) return { ok: false, status: v.__status, text: async () => v.body || '' };
    return { ok: true, status: 200, text: async () => JSON.stringify(v) };
  };
  return { fetchImpl, calls };
}
const okAnswers = (host) => ({
  'api.perplexity.ai': { results: [{ title: 'P1', url: 'https://p.example/1', snippet: 's' }, { title: 'P2', url: 'https://p.example/2', snippet: 's' }] },
  'api.search.brave.com': { web: { results: [{ title: 'B1', url: 'https://b.example/1', description: 'd' }, { title: 'B2', url: 'https://b.example/2', description: 'd' }, { title: 'B3', url: 'https://b.example/3', description: 'd' }] } },
  'google.serper.dev': { organic: [{ title: 'S1', link: 'https://s.example/1', snippet: 's' }] },
  'api.tavily.com': { results: [{ title: 'T1', url: 'https://t.example/1', content: 'c' }] },
}[host] || { __status: 404 });

const agentsOf = (...models) => models.map((m, i) => ({ name: ['owner-lead', 'sam', 'hazel', 'rowan'][i] || `a${i}`, model: m }));
const FALLBACK = { fallbackOnly: true, inUse: 'duckduckgo', inUseLabel: 'DuckDuckGo (scraped, no key)' };
const KEYED = { fallbackOnly: false, inUse: 'brave', inUseLabel: 'Brave Search API' };

/** Captures console output while fn runs. */
async function captureConsole(fn) {
  const out = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(keep)) console[k] = (...a) => { out.push(a.map(String).join(' ')); };
  try { return { value: await fn(), out }; } finally { Object.assign(console, keep); }
}

function resetSettings() {
  settings.updateSettings({ providers: { perplexity: null }, webSearch: {} });
}
function liveWs(fetchImpl = noNet) {
  return WS.createWebSearch({ getSetting: (k) => settings.getSetting(k), getProviderKey: (p) => settings.getProviderKey(p), getProviderUrl: () => '', fetchImpl, dataDir: iso.data, log: () => {} });
}
let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
const store = SS.createOfferStore({ dataDir: iso.data, now: () => clock });
function routeDeps(over = {}) {
  return {
    adminSession: true, stillAdmin: () => true, agents: agentsOf('anthropic/claude-x'), ws: liveWs(), svc: store, body: {}, userId: '1',
    getSetting: (k) => settings.getSetting(k), getProviderKey: (p) => settings.getProviderKey(p), getProviderUrl: () => '',
    updateSettings: (p) => settings.updateSettings(p), fetchImpl: noNet, spendRefusal: () => null,
    ...over,
  };
}

// ── needsSearch ──────────────────────────────────────────────────────────────────────────────────────────────────────
test('needsSearch: only claude-sdk and codex-cli agents -> false', () => {
  assert.strictEqual(SS.needsSearch(agentsOf('claude-sdk/claude-x', 'codex-cli/gpt-x'), FALLBACK), false);
});
test('needsSearch: one anthropic/ API agent -> true; codex/ (the gateway) -> true', () => {
  assert.strictEqual(SS.needsSearch(agentsOf('claude-sdk/claude-x', 'anthropic/claude-x'), FALLBACK), true);
  assert.strictEqual(SS.needsSearch(agentsOf('codex/gpt-x'), FALLBACK), true);
});
test('needsSearch: a local/ (or ollama/) agent -> true', () => {
  assert.strictEqual(SS.needsSearch(agentsOf('claude-sdk/claude-x', 'local/qwen-x'), FALLBACK), true);
  assert.strictEqual(SS.needsSearch(agentsOf('ollama/llama-x'), FALLBACK), true);
});
test('needsSearch: a search key configured -> false; no agents or no model -> false', () => {
  assert.strictEqual(SS.needsSearch(agentsOf('anthropic/claude-x', 'openrouter/x/y'), KEYED), false);
  assert.strictEqual(SS.needsSearch([], FALLBACK), false);
  assert.strictEqual(SS.needsSearch([{ name: 'sam' }], FALLBACK), false);
  assert.strictEqual(SS.needsSearch(agentsOf('anthropic/claude-x'), null), false);
});
test('needsSearch: with a real web-search summary, a Brave key turns it off and a disabled one does not', () => {
  const mk = (webSearch) => WS.createWebSearch({ getSetting: (k) => (k === 'webSearch' ? webSearch : undefined), fetchImpl: noNet, dataDir: iso.data, log: () => {} }).summary();
  const list = agentsOf('google/gemini-x');
  assert.strictEqual(SS.needsSearch(list, mk({})), true);
  assert.strictEqual(SS.needsSearch(list, mk({ keys: { brave: KEY } })), false);
  assert.strictEqual(SS.needsSearch(list, mk({ keys: { brave: KEY }, disabled: ['brave'] })), true);
});

// ── default order ────────────────────────────────────────────────────────────────────────────────────────────────────
test('web-search: Perplexity is first by default; a saved order is kept as it is', () => {
  assert.deepStrictEqual(WS.DEFAULT_ORDER, ['perplexity', 'brave', 'serper', 'tavily', 'searxng', 'duckduckgo']);
  const def = WS.createWebSearch({ getSetting: () => undefined, fetchImpl: noNet, dataDir: iso.data, log: () => {} });
  assert.deepStrictEqual(def.config().order, ['perplexity', 'brave', 'serper', 'tavily', 'searxng', 'duckduckgo']);
  const saved = WS.createWebSearch({ getSetting: (k) => (k === 'webSearch' ? { order: ['brave', 'perplexity', 'serper', 'tavily', 'searxng', 'duckduckgo'] } : undefined), fetchImpl: noNet, dataDir: iso.data, log: () => {} });
  assert.deepStrictEqual(saved.config().order, ['brave', 'perplexity', 'serper', 'tavily', 'searxng', 'duckduckgo']);
});

// ── testCandidate ────────────────────────────────────────────────────────────────────────────────────────────────────
test('testCandidate: success counts the results and calls ONLY that backend, with the candidate key', async () => {
  for (const [svc, host, n] of [['brave', 'api.search.brave.com', 3], ['perplexity', 'api.perplexity.ai', 2], ['serper', 'google.serper.dev', 1], ['tavily', 'api.tavily.com', 1]]) {
    const { fetchImpl, calls } = stubFetch(okAnswers);
    const r = await SS.testCandidate(svc, KEY, { fetchImpl, spendRefusal: () => null });
    assert.deepStrictEqual(r, { ok: true, count: n }, svc);
    assert.deepStrictEqual(calls.map(c => c.host), [host], `${svc}: one call, no fall-through`);
    assert.match(JSON.stringify(calls[0].init.headers), new RegExp(KEY), `${svc}: the candidate key is sent`);
    if (calls[0].init.body) assert.match(String(calls[0].init.body), /weather forecast tomorrow/);
  }
});
test('testCandidate: 401/403 and "invalid key" -> refused; 0 results -> empty; no fall-through to DuckDuckGo', async () => {
  for (const ans of [{ __status: 401, body: 'Unauthorized' }, { __status: 403 }, { __status: 400, body: '{"error":"Invalid API key"}' }]) {
    const { fetchImpl, calls } = stubFetch(() => ans);
    const r = await SS.testCandidate('brave', KEY, { fetchImpl, spendRefusal: () => null });
    assert.deepStrictEqual(r, { ok: false, reason: 'refused', message: 'That key was refused. Check it and try again.' });
    assert.strictEqual(calls.length, 1);
  }
  const { fetchImpl, calls } = stubFetch(() => ({ web: { results: [] } }));
  const r = await SS.testCandidate('brave', KEY, { fetchImpl, spendRefusal: () => null });
  assert.deepStrictEqual(r, { ok: false, reason: 'empty', message: 'The search worked but found nothing. Try again in a minute.' });
  assert.deepStrictEqual(calls.map(c => c.host), ['api.search.brave.com']);
});
test('testCandidate: ENOTFOUND, ECONNREFUSED, fetch failed and a timeout -> network, naming the service', async () => {
  for (const err of [new Error('getaddrinfo ENOTFOUND api.tavily.com'), new Error('connect ECONNREFUSED 192.0.2.1:443'), new TypeError('fetch failed'), Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })]) {
    const { fetchImpl } = stubFetch(() => err);
    const r = await SS.testCandidate('tavily', KEY, { fetchImpl, spendRefusal: () => null });
    assert.deepStrictEqual(r, { ok: false, reason: 'network', message: 'Could not reach Tavily. Check the internet connection and try again.' });
  }
});
test('testCandidate: the monthly spending cap -> cap, and nothing is sent', async () => {
  const { fetchImpl, calls } = stubFetch(okAnswers);
  const r = await SS.testCandidate('perplexity', KEY, { fetchImpl, spendRefusal: () => 'The monthly spending cap is reached.' });
  assert.deepStrictEqual(r, { ok: false, reason: 'cap', message: 'Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.' });
  assert.ok(!/Brave/.test(r.message), 'Brave is a paid backend under the same cap');
  assert.strictEqual(calls.length, 0);
});

// ── review round 1 ───────────────────────────────────────────────────────────────────────────────────────────────────
test('r1 testCandidate: a Perplexity key is always tested at Perplexity\'s official address, whatever the install configured', async () => {
  const { fetchImpl, calls } = stubFetch(okAnswers);
  const r = await SS.testCandidate('perplexity', KEY, { fetchImpl, spendRefusal: () => null, getProviderUrl: () => 'https://198.51.100.7/v1' });
  assert.deepStrictEqual(r, { ok: true, count: 2 });
  assert.deepStrictEqual(calls.map(c => c.host), ['api.perplexity.ai']);
});
test('r1 otherPerplexityHost: empty or the official address -> \'\'; anything else -> its host only', () => {
  assert.strictEqual(WS.PERPLEXITY_URL, 'https://api.perplexity.ai');
  for (const u of ['', null, undefined, 'https://api.perplexity.ai', 'https://api.perplexity.ai/', 'https://API.perplexity.ai']) assert.strictEqual(SS.otherPerplexityHost(u), '', String(u));
  assert.strictEqual(SS.otherPerplexityHost('https://198.51.100.7:8443/v1'), '198.51.100.7:8443');
  assert.strictEqual(SS.otherPerplexityHost('http://api.perplexity.ai'), 'api.perplexity.ai', 'plain http is another address');
  assert.strictEqual(SS.otherPerplexityHost('https://api.perplexity.ai/proxy'), 'api.perplexity.ai', 'another path is another address');
  assert.strictEqual(SS.otherPerplexityHost('https://user:secret@203.0.113.5/'), '203.0.113.5', 'never the credentials');
  assert.strictEqual(SS.otherPerplexityHost('not a url'), 'an unknown address');
});
test('r1 test-save: another Perplexity address is refused before any request, for a pasted key and for useProviderKey; nothing saved', async () => {
  const msg = 'Your Maestro sends Perplexity requests to another address (198.51.100.7). Choose Brave Search here, or change the Perplexity address in Settings first.';
  for (const body of [{ service: 'perplexity', key: KEY }, { service: 'perplexity', useProviderKey: true }]) {
    resetSettings(); fs.rmSync(store.file, { force: true });
    if (body.useProviderKey) settings.updateSettings({ providers: { perplexity: { apiKey: 'test-key-1111111111' } }, webSearch: { disabled: ['perplexity'] } });
    const s = stubFetch(okAnswers);
    const r = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: s.fetchImpl, getProviderUrl: (p) => (p === 'perplexity' ? 'https://198.51.100.7/v1' : ''), body }));
    assert.deepStrictEqual(r, { status: 200, body: { ok: false, reason: 'bad_request', message: msg } });
    assert.strictEqual(s.calls.length, 0, 'nothing sent');
    assert.strictEqual(settings.getProviderKey('perplexity') || '', body.useProviderKey ? 'test-key-1111111111' : '', 'nothing saved');
    if (body.useProviderKey) assert.deepStrictEqual(settings.getSetting('webSearch').disabled, ['perplexity']);
    assert.strictEqual(store.load().state, 'pending');
  }
  // the official address (a trailing slash too) goes ahead; another address does not stop Brave
  resetSettings();
  const ok = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: stubFetch(okAnswers).fetchImpl, getProviderUrl: () => 'https://api.perplexity.ai/', body: { service: 'perplexity', key: KEY }, log: () => {} }));
  assert.strictEqual(ok.body.ok, true);
  const brave = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: stubFetch(okAnswers).fetchImpl, getProviderUrl: () => 'https://198.51.100.7/v1', body: { service: 'brave', key: KEY }, log: () => {} }));
  assert.strictEqual(brave.body.ok, true);
});
test('r2 test-save: Perplexity settings that change during the test (address, or the saved key the test used) -> nothing saved, offer unchanged', async () => {
  const msg = 'Your Perplexity settings changed while this was being tested. Nothing was saved. Try again.';
  // the address changes while the test search runs
  resetSettings(); fs.rmSync(store.file, { force: true });
  let url = '';
  const s1 = stubFetch(okAnswers);
  const moving = async (u, init) => { url = 'https://198.51.100.7/v1'; return s1.fetchImpl(u, init); };
  const r1 = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: moving, getProviderUrl: (p) => (p === 'perplexity' ? url : ''), body: { service: 'perplexity', key: KEY } }));
  assert.deepStrictEqual(r1, { status: 200, body: { ok: false, reason: 'bad_request', message: msg } });
  assert.strictEqual(settings.getProviderKey('perplexity') || '', '', 'the pasted key is not saved');
  assert.strictEqual(store.load().state, 'pending');
  // useProviderKey: the saved key is replaced while the test runs
  resetSettings(); fs.rmSync(store.file, { force: true });
  settings.updateSettings({ providers: { perplexity: { apiKey: 'test-key-1111111111' } }, webSearch: { disabled: ['perplexity'] } });
  const s2 = stubFetch(okAnswers);
  const swapping = async (u, init) => { settings.updateSettings({ providers: { perplexity: { apiKey: 'test-key-2222222222' } } }); return s2.fetchImpl(u, init); };
  const r2 = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: swapping, body: { service: 'perplexity', useProviderKey: true } }));
  assert.deepStrictEqual(r2, { status: 200, body: { ok: false, reason: 'bad_request', message: msg } });
  assert.deepStrictEqual(settings.getSetting('webSearch').disabled, ['perplexity'], 'the other key is not switched on');
  assert.strictEqual(store.load().state, 'pending');
});
test('r1 redirects: every request that carries a key refuses redirects; a refused redirect reads as a network failure', async () => {
  for (const svc of ['perplexity', 'brave', 'serper', 'tavily']) {
    const { fetchImpl, calls } = stubFetch(okAnswers);
    assert.strictEqual((await SS.testCandidate(svc, KEY, { fetchImpl, spendRefusal: () => null })).ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].init.redirect, 'error', svc);
  }
  // the live instance too (the key from settings)
  const live = stubFetch(okAnswers);
  const ws = WS.createWebSearch({ getSetting: (k) => (k === 'webSearch' ? { keys: { serper: KEY } } : undefined), fetchImpl: live.fetchImpl, dataDir: iso.data, log: () => {}, spendRefusal: () => null });
  await ws.search('anything');
  assert.strictEqual(live.calls[0].host, 'google.serper.dev');
  assert.strictEqual(live.calls[0].init.redirect, 'error');
  // what fetch does with redirect: 'error' when the answer is a redirect
  const redirecting = async (url, init) => { if (init.redirect === 'error') throw new TypeError('fetch failed'); return { ok: true, status: 200, text: async () => '{}' }; };
  assert.deepStrictEqual(await SS.testCandidate('brave', KEY, { fetchImpl: redirecting, spendRefusal: () => null }),
    { ok: false, reason: 'network', message: 'Could not reach Brave Search. Check the internet connection and try again.' });
});
test('r1 test-save: admin rights are asked again after the test and before the save; not an admin any more -> 403, nothing saved', async () => {
  for (const stillAdmin of [() => false, () => { throw new Error('gone'); }, undefined, () => 'yes']) {
    resetSettings(); fs.rmSync(store.file, { force: true });
    const order = [];
    const s = stubFetch((h) => { order.push('fetch'); return okAnswers(h); });
    const r = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: s.fetchImpl, stillAdmin: stillAdmin && (() => { order.push('stillAdmin'); return stillAdmin(); }), body: { service: 'brave', key: KEY }, log: () => {} }));
    assert.deepStrictEqual(r, { status: 403, body: { error: 'Sign in with an admin account in your browser to set up web search.' } });
    assert.strictEqual((settings.getSetting('webSearch').keys || {}).brave, undefined, 'nothing saved');
    assert.strictEqual(store.load().state, 'pending', 'the offer is not done');
    if (stillAdmin) assert.deepStrictEqual(order, ['fetch', 'stillAdmin'], 'asked after the test');
  }
  resetSettings();
  const p = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: stubFetch(okAnswers).fetchImpl, stillAdmin: () => false, body: { service: 'perplexity', key: KEY }, log: () => {} }));
  assert.strictEqual(p.status, 403);
  assert.strictEqual(settings.getProviderKey('perplexity') || '', '', 'no Perplexity key saved');
});
test('r1 SearXNG: parseDockerPort reads `docker port` output', () => {
  assert.strictEqual(WS.parseDockerPort('127.0.0.1:8890\n'), 8890);
  assert.strictEqual(WS.parseDockerPort('0.0.0.0:8891\n[::]:8891\n'), 8891);
  assert.strictEqual(WS.parseDockerPort('8080/tcp -> 127.0.0.1:8892'), 8892);
  for (const s of ['', null, undefined, 'Error: No public port \'8080/tcp\' published for hub-searxng', 'garbage', '127.0.0.1:99999']) assert.strictEqual(WS.parseDockerPort(s), null, String(s));
});
test('r1 SearXNG: the own-port exemption needs a RUNNING container and only covers the port Docker publishes', async () => {
  assert.strictEqual(WS.searxngOwnPort({ container: 'running', publishedPort: 8890, url: 'http://127.0.0.1:9300' }), 8890, 'the published port, not the saved URL\'s');
  for (const st of [{ container: 'exited', publishedPort: 8890 }, { container: 'created', url: 'http://127.0.0.1:8890' }, { container: 'running', publishedPort: null, url: 'http://127.0.0.1:8890' }, { container: null }, null]) {
    assert.strictEqual(WS.searxngOwnPort(st), 0, JSON.stringify(st));
  }
  // status(): docker port is asked only while the container runs
  const mk = (state, portOut) => {
    const asked = [];
    const docker = async (args) => { asked.push(args.join(' ')); if (args[0] === 'inspect') return { stdout: `${state}\n` }; if (args[0] === 'port') return { stdout: portOut }; throw new Error('unexpected'); };
    return { ws: WS.createWebSearch({ getSetting: () => ({}), docker, fetchImpl: noNet, dataDir: iso.data, log: () => {} }), asked };
  };
  const run = mk('running', '127.0.0.1:8895\n');
  const st = await run.ws.searxng.status();
  assert.strictEqual(st.container, 'running'); assert.strictEqual(st.publishedPort, 8895);
  assert.deepStrictEqual(run.asked, ['inspect -f {{.State.Status}} hub-searxng', 'port hub-searxng 8080']);
  assert.strictEqual(WS.searxngOwnPort(st), 8895);
  const ex = mk('exited', '127.0.0.1:8895\n');
  const st2 = await ex.ws.searxng.status();
  assert.strictEqual(st2.publishedPort, null);
  assert.deepStrictEqual(ex.asked, ['inspect -f {{.State.Status}} hub-searxng']);
  assert.strictEqual(WS.searxngOwnPort(st2), 0);
});
test('r1 server: the SearXNG start route uses searxngOwnPort, and test-save gets stillAdmin from a fresh user record and the session check', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = src.slice(src.indexOf("pathname === '/api/websearch/searxng/start'"), src.indexOf("pathname === '/api/websearch/searxng/stop'"));
  assert.match(start, /ownPort = wsLib\.searxngOwnPort\(await ws\.searxng\.status\(\)\)/);
  assert.doesNotMatch(start, /st\.container\) ownPort/);
  const route = src.slice(src.indexOf('searchSetupLib.routeSearchSetup(action'), src.indexOf('// POST /api/agents/:name/optimize-team'));
  assert.match(route, /stillAdmin: \(\) => \{/);
  assert.match(route, /hubAuth\.sessionStillValid\(req\.hubSessionId, req\.hubUser\.id\)/);
  assert.match(route, /const fresh = hubAuth\.getUser\(req\.hubUser\.id\);\s*return !!\(fresh && !fresh\.disabled && access\.isAdmin\(fresh\)\);/);
});
test('testCandidate: a short key, whitespace inside or an unknown service -> bad_request, nothing sent', async () => {
  const { fetchImpl, calls } = stubFetch(okAnswers);
  for (const [svc, k] of [['brave', 'short'], ['brave', 'test-key 0000000000'], ['brave', ''], ['brave', null], ['duckduckgo', KEY], ['searxng', KEY]]) {
    const r = await SS.testCandidate(svc, k, { fetchImpl, spendRefusal: () => null });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, 'bad_request', `${svc} ${k}`);
  }
  assert.strictEqual(calls.length, 0);
});

// ── routes ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('routes: anyone but an admin\'s own browser session gets 403', async () => {
  for (const a of ['get', 'test-save', 'offer']) {
    const r = await SS.routeSearchSetup(a, routeDeps({ adminSession: false, body: { service: 'brave', key: KEY, choice: 'never' } }));
    assert.strictEqual(r.status, 403, a);
  }
});
test('GET: the answer shape, needed with an API agent and only the fallback; services with their words and links', async () => {
  resetSettings(); fs.rmSync(store.file, { force: true });
  const r = await SS.routeSearchSetup('get', routeDeps());
  assert.strictEqual(r.status, 200);
  const b = r.body;
  assert.deepStrictEqual(Object.keys(b).sort(), ['fallbackOnly', 'inUse', 'needed', 'offer', 'perplexityKeySaved', 'services']);
  assert.strictEqual(b.needed, true); assert.strictEqual(b.fallbackOnly, true); assert.strictEqual(b.inUse, null); assert.strictEqual(b.perplexityKeySaved, false);
  assert.deepStrictEqual(b.offer, { show: true, state: 'pending', until: null });
  assert.deepStrictEqual(b.services.map(s => [s.id, s.name, s.recommended, s.other, s.configured]), [
    ['perplexity', 'Perplexity', true, false, false], ['brave', 'Brave Search', false, false, false], ['serper', 'Serper', false, true, false], ['tavily', 'Tavily', false, true, false]]);
  assert.strictEqual(b.services[0].line, 'Best results in our tests. About $5 per 1,000 searches.');
  assert.strictEqual(b.services[1].line, 'Has a free plan.');
  assert.deepStrictEqual(b.services.map(s => s.keyUrl), ['https://www.perplexity.ai/account/api/keys', 'https://brave.com/search/api/', 'https://serper.dev/api-key', 'https://app.tavily.com/home']);
  const subs = await SS.routeSearchSetup('get', routeDeps({ agents: agentsOf('claude-sdk/claude-x') }));
  assert.strictEqual(subs.body.needed, false); assert.strictEqual(subs.body.offer.show, false);
});
test('test-save: a refused key is not saved; a working Brave key is saved, Brave leaves disabled, the offer is done; the key is never returned or logged', async () => {
  resetSettings(); fs.rmSync(store.file, { force: true });
  settings.updateSettings({ webSearch: { disabled: ['brave'], order: ['duckduckgo'] } });
  const refused = stubFetch(() => ({ __status: 401, body: `bad key ${KEY}` }));
  const bad = await captureConsole(() => SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: refused.fetchImpl, body: { service: 'brave', key: KEY } })));
  assert.deepStrictEqual(bad.value.body, { ok: false, reason: 'refused', message: 'That key was refused. Check it and try again.' });
  assert.strictEqual((settings.getSetting('webSearch').keys || {}).brave, undefined, 'nothing saved on failure');
  assert.strictEqual(store.load().state, 'pending');

  const good = stubFetch(okAnswers);
  const ok = await captureConsole(() => SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: good.fetchImpl, body: { service: 'brave', key: `  ${KEY}  ` } })));
  assert.deepStrictEqual(ok.value.body, { ok: true, count: 3, message: 'Works: 3 results for a test search. Saved.' });
  const w = settings.getSetting('webSearch');
  assert.strictEqual(w.keys.brave, KEY, 'saved trimmed under webSearch.keys');
  assert.deepStrictEqual(w.disabled, [], 'brave leaves the disabled list');
  assert.deepStrictEqual(w.order, ['duckduckgo'], 'the saved order is kept');
  assert.strictEqual(store.load().state, 'done');
  for (const c of [bad, ok]) {
    assert.ok(!JSON.stringify(c.value).includes(KEY), 'the answer never holds the key');
    assert.ok(c.out.length > 0, 'something is logged');
    for (const line of c.out) assert.ok(!line.includes(KEY), `the log never holds the key: ${line}`);
  }
});
test('test-save: a Perplexity key goes to providers.perplexity.apiKey (the key web search reads)', async () => {
  resetSettings();
  const good = stubFetch(okAnswers);
  const r = await captureConsole(() => SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: good.fetchImpl, body: { service: 'perplexity', key: KEY } })));
  assert.strictEqual(r.value.body.ok, true);
  assert.strictEqual(settings.getProviderKey('perplexity'), KEY);
  assert.strictEqual(liveWs().configured('perplexity'), true);
  for (const line of r.out) assert.ok(!line.includes(KEY));
});
test('test-save: bad_request for a short key or whitespace inside, and nothing is sent or saved', async () => {
  resetSettings();
  const s = stubFetch(okAnswers);
  for (const key of ['abc', 'test key 000000000', undefined]) {
    const r = await SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: s.fetchImpl, body: { service: 'serper', key } }));
    assert.strictEqual(r.body.ok, false); assert.strictEqual(r.body.reason, 'bad_request');
  }
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual((settings.getSetting('webSearch').keys || {}).serper, undefined);
});
test('test-save useProviderKey: tests the saved Perplexity key and only removes perplexity from disabled', async () => {
  resetSettings(); fs.rmSync(store.file, { force: true });
  settings.updateSettings({ providers: { perplexity: { apiKey: KEY } }, webSearch: { disabled: ['perplexity', 'serper'] } });
  const g0 = await SS.routeSearchSetup('get', routeDeps());
  assert.strictEqual(g0.body.perplexityKeySaved, true);
  const s = stubFetch(okAnswers);
  const r = await captureConsole(() => SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: s.fetchImpl, body: { service: 'perplexity', useProviderKey: true } })));
  assert.deepStrictEqual(r.value.body, { ok: true, count: 2, message: 'Works: 2 results for a test search. Saved.' });
  assert.deepStrictEqual(s.calls.map(c => c.host), ['api.perplexity.ai']);
  assert.strictEqual(s.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepStrictEqual(settings.getSetting('webSearch').disabled, ['serper']);
  assert.strictEqual(settings.getProviderKey('perplexity'), KEY, 'the provider key is unchanged');
  for (const line of r.out) assert.ok(!line.includes(KEY));
  // not for another service, and not without a saved key
  assert.strictEqual((await SS.routeSearchSetup('test-save', routeDeps({ body: { service: 'brave', useProviderKey: true } }))).body.reason, 'bad_request');
  resetSettings();
  assert.strictEqual((await SS.routeSearchSetup('test-save', routeDeps({ body: { service: 'perplexity', useProviderKey: true } }))).body.reason, 'bad_request');
});
test('test-save useProviderKey: a refused provider key leaves disabled as it is', async () => {
  resetSettings();
  settings.updateSettings({ providers: { perplexity: { apiKey: KEY } }, webSearch: { disabled: ['perplexity'] } });
  const s = stubFetch(() => ({ __status: 401 }));
  const r = await captureConsole(() => SS.routeSearchSetup('test-save', routeDeps({ fetchImpl: s.fetchImpl, body: { service: 'perplexity', useProviderKey: true } })));
  assert.strictEqual(r.value.body.reason, 'refused');
  assert.deepStrictEqual(settings.getSetting('webSearch').disabled, ['perplexity']);
});

// ── the offer ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('offer: Not now hides the card for 24 h, then it shows again; Don\'t ask again hides it for good; the file is 0600', async () => {
  resetSettings(); fs.rmSync(store.file, { force: true });
  clock = Date.UTC(2026, 10, 28, 12, 0, 0);
  const r = await SS.routeSearchSetup('offer', routeDeps({ body: { choice: 'not_now' }, userId: '7' }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, offer: { show: false, state: 'not_now', until: new Date(clock + 24 * HOUR).toISOString() } });
  const rec = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.deepStrictEqual(rec, { state: 'not_now', at: new Date(clock).toISOString(), by: '7', until: new Date(clock + 24 * HOUR).toISOString() });
  assert.strictEqual(fs.statSync(store.file).mode & 0o777, 0o600);
  clock += 23 * HOUR;
  assert.strictEqual((await SS.routeSearchSetup('get', routeDeps())).body.offer.show, false);
  clock += 2 * HOUR;
  assert.strictEqual((await SS.routeSearchSetup('get', routeDeps())).body.offer.show, true, 'after 24 h it is asked again');
  const n = await SS.routeSearchSetup('offer', routeDeps({ body: { choice: 'never' } }));
  assert.deepStrictEqual(n.body.offer, { show: false, state: 'never', until: null });
  clock += 1000 * HOUR;
  assert.strictEqual((await SS.routeSearchSetup('get', routeDeps())).body.offer.show, false);
  assert.strictEqual((await SS.routeSearchSetup('offer', routeDeps({ body: { choice: 'later' } }))).status, 400);
  assert.deepStrictEqual(fs.readdirSync(iso.data).filter(f => f.endsWith('.tmp')), [], 'no temporary file left');
});
test('offer: a damaged state file reads as pending', () => {
  fs.writeFileSync(store.file, '{not json');
  assert.strictEqual(store.load().state, 'pending');
});

// ── readiness and For your review ────────────────────────────────────────────────────────────────────────────────────
const ready = (deps) => createReadiness({ hasUsers: () => true, listUsers: () => [{ login: 'owner', role: 'admin', totpEnabled: true }], ...deps }).check();
const fallbackSummary = () => ({ inUse: 'duckduckgo', inUseLabel: 'DuckDuckGo (scraped, no key)', fallbackOnly: true, chain: ['duckduckgo'] });
test('readiness: while needed, search is a warning "Web search is weak for some agents" with the web search link', async () => {
  const r = await ready({ agents: async () => agentsOf('claude-sdk/claude-x', 'anthropic/claude-x'), searchSummary: fallbackSummary });
  const it = r.items.find(i => i.id === 'search');
  assert.strictEqual(it.level, 'warn');
  assert.strictEqual(it.title, 'Web search is weak for some agents');
  assert.strictEqual(it.detail, 'They use a free search that often finds little. Add a search service in Settings, Tools and connections.');
  assert.deepStrictEqual(it.action, { label: 'Open web search settings', href: '/?websearch=1' });
  assert.strictEqual(it.needed, true);
  // For your review: a real warning (Worth doing), not a suggestion
  const p = R.build({ readiness: r, now: Date.UTC(2026, 10, 28) }).problems.find(x => x.id === 'ready:search');
  assert.strictEqual(p.tier, 'worth');
});
test('readiness: not needed (only subscription agents) keeps today\'s fallback item, still a suggestion; a key is ok', async () => {
  const r = await ready({ agents: async () => agentsOf('claude-sdk/claude-x', 'codex-cli/gpt-x'), searchSummary: fallbackSummary });
  const it = r.items.find(i => i.id === 'search');
  assert.strictEqual(it.title, 'Web search is using the free fallback; results are thin');
  assert.strictEqual(it.needed, undefined);
  assert.strictEqual(R.build({ readiness: r, now: Date.UTC(2026, 10, 28) }).problems.find(x => x.id === 'ready:search').tier, 'suggest');
  const keyed = await ready({ agents: async () => agentsOf('anthropic/claude-x'), searchSummary: () => ({ inUse: 'brave', inUseLabel: 'Brave Search API', fallbackOnly: false, chain: ['brave', 'duckduckgo'] }) });
  assert.strictEqual(keyed.items.find(i => i.id === 'search').level, 'ok');
});
test('readiness: search switched off entirely with an API agent is the needed warning too', async () => {
  const r = await ready({ agents: async () => agentsOf('openai/gpt-x'), searchSummary: () => ({ inUse: null, inUseLabel: null, fallbackOnly: true, chain: [] }) });
  assert.strictEqual(r.items.find(i => i.id === 'search').title, 'Web search is weak for some agents');
});

// ── the lead's brief line ────────────────────────────────────────────────────────────────────────────────────────────
test('leadBriefLine: while needed and the offer is pending or not now; never for never/done or when not needed', () => {
  const list = agentsOf('anthropic/claude-x');
  const line = SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: { state: 'pending' } });
  assert.match(line, /^- Web search/);
  assert.match(line, /some agents have only a weak free web search/);
  assert.doesNotMatch(line, /can't search the web yet/);
  assert.match(line, /card in your chat/);
  assert.match(line, /never be typed into the chat/);
  assert.match(line, /\/\?websearch=1/);
  assert.ok(!line.includes('\n'));
  assert.ok(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: { state: 'not_now' } }));
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: { state: 'never' } }), '');
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: { state: 'done' } }), '');
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: KEYED, offer: { state: 'pending' } }), '');
  assert.strictEqual(SS.leadBriefLine({ agents: agentsOf('claude-sdk/claude-x'), summary: FALLBACK, offer: { state: 'pending' } }), '');
});
test('r1 leadBriefLine: the card\'s own rule: Not now within 24 h -> no line; after 24 h -> the line; the same as the store\'s view', () => {
  const list = agentsOf('anthropic/claude-x');
  const T = Date.UTC(2026, 10, 28, 12, 0, 0);
  const rec = { state: 'not_now', at: new Date(T).toISOString(), by: '1', until: new Date(T + 24 * HOUR).toISOString() };
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: rec, now: T + HOUR }), '', 'within 24 h');
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: rec, now: T + 23.9 * HOUR }), '', 'still within 24 h');
  assert.match(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: rec, now: T + 25 * HOUR }), /^- Web search/, 'after 24 h');
  // the same answer as the card's view at the same moment
  for (const t of [T + HOUR, T + 25 * HOUR]) {
    const s = SS.createOfferStore({ dataDir: iso.data, now: () => t });
    assert.strictEqual(!!SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: rec, now: t }), s.view(true, rec).show);
  }
  assert.deepStrictEqual(SS.offerView(true, rec, T + HOUR), { show: false, state: 'not_now', until: rec.until });
  assert.strictEqual(SS.leadBriefLine({ agents: list, summary: FALLBACK, offer: undefined }).length > 0, true, 'no record yet = pending');
});

// ── SearXNG port ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('SearXNG port: the hub\'s own port and a busy one are refused; none given picks the first free from 8890', async () => {
  const busy = new Set([8890, 8891]);
  const isFree = async (p) => !busy.has(p);
  const msg = 'That port is in use. Leave it empty to pick a free one.';
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: 8888, hubPort: 8888, isFree }), { ok: false, error: msg });
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: 9100, hubPort: 9100, isFree }), { ok: false, error: msg }, 'the hub\'s PORT');
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: 8888, hubPort: 9100, isFree }), { ok: false, error: msg }, '8888 is never used');
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: 8891, hubPort: 8888, isFree }), { ok: false, error: msg });
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: '9200', hubPort: 8888, isFree }), { ok: true, port: 9200 });
  assert.deepStrictEqual(await WS.pickSearxngPort({ port: '', hubPort: 8888, isFree }), { ok: true, port: 8892 });
  assert.deepStrictEqual(await WS.pickSearxngPort({ hubPort: 8892, isFree }), { ok: true, port: 8893 }, 'skips the hub\'s own port');
  assert.strictEqual((await WS.pickSearxngPort({ port: 80, hubPort: 8888, isFree })).ok, false);
  assert.strictEqual((await WS.pickSearxngPort({ hubPort: 8888, isFree: async () => false })).ok, false);
});
test('SearXNG port: the listen test on 127.0.0.1 sees a port in use', async () => {
  const srv = net.createServer();
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const p = srv.address().port;
  try {
    assert.strictEqual(await WS.portFree(p), false);
    assert.deepStrictEqual(await WS.pickSearxngPort({ port: p, hubPort: 8888 }), { ok: false, error: 'That port is in use. Leave it empty to pick a free one.' });
  } finally { await new Promise((res) => srv.close(res)); }
  assert.strictEqual(await WS.portFree(p), true);
});

// ── the DuckDuckGo-only line ─────────────────────────────────────────────────────────────────────────────────────────
test('render: with only DuckDuckGo, the agent reads one line saying no search service is set up', async () => {
  const html = '<table><tr><td><a class="result-link" href="https://example.org/a">Example A</a></td></tr><tr><td class="result-snippet">Snippet</td></tr></table>';
  const ws = WS.createWebSearch({ getSetting: () => undefined, getProviderKey: () => '', fetchImpl: async () => ({ ok: true, status: 200, text: async () => html }), dataDir: iso.data, log: () => {} });
  const text = ws.render(await ws.search('anything'));
  assert.ok(text.startsWith('No search service is set up, so this used the free fallback (DuckDuckGo); results may be thin or missing.\n\n'), text);
  assert.match(text, /results are thin$/, 'the old thin note stays');
  // a keyed install that fell through to DuckDuckGo does not get the line
  const keyed = WS.createWebSearch({ getSetting: (k) => (k === 'webSearch' ? { keys: { brave: KEY } } : undefined), getProviderKey: () => '', fetchImpl: async (u) => (String(u).includes('brave') ? { ok: false, status: 500, text: async () => '' } : { ok: true, status: 200, text: async () => html }), dataDir: iso.data, log: () => {} });
  assert.ok(!keyed.render(await keyed.search('anything')).includes('No search service is set up'));
});
