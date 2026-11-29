'use strict';
/**
 * Web search set-up: installs whose agents can't search by themselves get a search service with as few steps as possible.
 *
 * Only agents on claude-sdk/ and codex-cli/ models have their own search; every other agent (anthropic/, openai/, google/,
 * openrouter/, perplexity/, codex/ through the gateway, local models) searches through the hub's WebSearch tool
 * (lib/web-search), which with no key falls back to DuckDuckGo scraping.
 *
 *   needsSearch(agents, summary)            "needs search set-up": one such agent AND summary.fallbackOnly
 *   createOfferStore({ dataDir, now })      data/search-offer.json { state, at, by, until }: pending | not_now (24 h) | never | done
 *   testCandidate(service, key, deps)       ONE real search through that backend only -> { ok, count } | { ok: false, reason, message }
 *   saveKey(service, key, deps)             the existing settings paths (webSearch.keys.<service>, providers.perplexity.apiKey)
 *   routeSearchSetup(action, deps)          GET /api/search-setup, POST /api/search-setup/test-save | offer -> { status, body }
 *   leadBriefLine({ agents, summary, offer }) the lead's one brief line while set-up is needed
 *
 * A key is tested before it is saved, only from an admin's own browser session; it is never logged, echoed or returned.
 */
const fs = require('fs');
const path = require('path');

const OWN_SEARCH_PREFIXES = ['claude-sdk', 'codex-cli'];
const SERVICE_IDS = ['perplexity', 'brave', 'serper', 'tavily'];
const SERVICES = [
  { id: 'perplexity', name: 'Perplexity', line: 'Best results in our tests. About $5 per 1,000 searches.', keyUrl: 'https://www.perplexity.ai/account/api/keys', recommended: true, other: false },
  { id: 'brave', name: 'Brave Search', line: 'Has a free plan.', keyUrl: 'https://brave.com/search/api/', recommended: false, other: false },
  { id: 'serper', name: 'Serper', line: '', keyUrl: 'https://serper.dev/api-key', recommended: false, other: true },
  { id: 'tavily', name: 'Tavily', line: '', keyUrl: 'https://app.tavily.com/home', recommended: false, other: true },
];
const TEST_QUERY = 'weather forecast tomorrow';
const NOT_NOW_MS = 24 * 60 * 60 * 1000;
const STATES = ['pending', 'not_now', 'never', 'done'];

const WORDS = {
  title: 'Web search',
  intro: 'Some of your agents search the web through your Maestro. Without a search service they find little, and sometimes nothing.',
  skipLine: 'Until you add one, those agents use a free search that often finds little.',
  card: 'Web search is weak for some of your agents. Add a search service?',
  ok: (n) => `Works: ${n} results for a test search. Saved.`,
  refused: 'That key was refused. Check it and try again.',
  empty: 'The search worked but found nothing. Try again in a minute.',
  network: (name) => `Could not reach ${name}. Check the internet connection and try again.`,
  cap: 'Your monthly spending cap stops paid searches. Raise it in Settings, Models and money.',
  otherPerplexityUrl: (host) => `Your Maestro sends Perplexity requests to another address (${host}). Choose Brave Search here, or change the Perplexity address in Settings first.`,
  notAdmin: 'Sign in with an admin account in your browser to set up web search.',
  changed: 'Your Perplexity settings changed while this was being tested. Nothing was saved. Try again.',
  badKey: 'That does not look like a complete key. Copy the whole key and paste it again.',
  badService: 'Choose Perplexity, Brave Search, Serper or Tavily.',
  noProviderKey: 'No Perplexity key is saved yet. Paste one in the box instead.',
};

const nameOf = (id) => (SERVICES.find(s => s.id === id) || {}).name || String(id || '');
const prefixOf = (model) => { const m = String(model || ''); return m.includes('/') ? m.split('/')[0].toLowerCase() : ''; };

/** Does an agent search only through the hub: its model is not on claude-sdk/ or codex-cli/ (codex/ goes through the gateway). */
function searchesThroughHub(agent) {
  if (!agent || typeof agent !== 'object') return false;
  const p = prefixOf(agent.model);
  if (!p) return false;   // no model named: nothing to tell
  return !OWN_SEARCH_PREFIXES.includes(p);
}

/** "Needs search set-up": at least one agent that searches through the hub, and the hub has only the DuckDuckGo fallback (or nothing). */
function needsSearch(agents, summary) {
  const list = Array.isArray(agents) ? agents : [];
  if (!summary || summary.fallbackOnly !== true) return false;
  return list.some(searchesThroughHub);
}

// ── Offer state (data/search-offer.json) ───────────────────────────────────────────────────────────────────────────
function createOfferStore({ dataDir = path.join(__dirname, '..', 'data'), now = () => Date.now() } = {}) {
  const file = path.join(dataDir, 'search-offer.json');
  const blank = () => ({ state: 'pending', at: null, by: null, until: null });
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!j || typeof j !== 'object' || !STATES.includes(j.state)) return blank();
      return { state: j.state, at: j.at || null, by: j.by == null ? null : String(j.by), until: j.until || null };
    } catch { return blank(); }
  }
  function save(rec) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
    return rec;
  }
  function set(state, by) {
    const t = now();
    return save({ state, at: new Date(t).toISOString(), by: by == null ? null : String(by), until: state === 'not_now' ? new Date(t + NOT_NOW_MS).toISOString() : null });
  }
  /** choice: 'not_now' | 'never'. */
  function answer(choice, by) {
    if (choice !== 'not_now' && choice !== 'never') throw Object.assign(new Error('choice: not_now or never'), { status: 400 });
    return set(choice, by);
  }
  function markDone(by) { return set('done', by); }
  /** What the pages read: { show, state, until }. */
  function view(needed, rec = load()) { return offerView(needed, rec, now()); }
  return { file, load, answer, markDone, view };
}

/** The card's rule, pure: show while needed, not 'never' and not within Not now's 24 h. rec: { state, until }; nowMs: a time in ms. */
function offerView(needed, rec, nowMs = Date.now()) {
  const r = rec && typeof rec === 'object' ? rec : { state: 'pending', until: null };
  const snoozed = r.state === 'not_now' && !!r.until && Date.parse(r.until) > nowMs;
  return { show: !!needed && r.state !== 'never' && !snoozed, state: r.state, until: r.until || null };
}

// ── Key test and save ──────────────────────────────────────────────────────────────────────────────────────────────
/** A key as pasted: outer spaces trimmed; '' when too short or with whitespace inside. */
function cleanKey(key) {
  if (typeof key !== 'string') return '';
  const k = key.trim();
  if (k.length < 8 || /\s/.test(k)) return '';
  return k;
}

/** Maps one failed backend attempt (web-search's tried[].error) to a reason. */
function reasonOf(error) {
  const e = String(error || '');
  if (e === 'no results') return 'empty';
  if (/^HTTP (401|403)\b/.test(e) || /unauthor|invalid[\s_-]*(api[\s_-]*)?key/i.test(e)) return 'refused';
  return 'network';   // ENOTFOUND, ECONNREFUSED, timeouts, "fetch failed", an aborted request, and any other answer we can't use
}

/**
 * testCandidate(service, key, deps) -> { ok: true, count } | { ok: false, reason, message }
 * ONE search ("weather forecast tomorrow", max 5) through that backend ONLY: a web-search instance whose settings hold just
 * this key, with every other backend switched off (no fall-through to DuckDuckGo); Perplexity always at its official address.
 * deps: { fetchImpl, spendRefusal, timeoutMs, createWebSearch }. Nothing is logged by the instance (its log is silent).
 */
async function testCandidate(service, key, deps = {}) {
  if (!SERVICE_IDS.includes(service)) return { ok: false, reason: 'bad_request', message: WORDS.badService };
  const k = cleanKey(key);
  if (!k) return { ok: false, reason: 'bad_request', message: WORDS.badKey };
  const ws = require('./web-search');
  const make = deps.createWebSearch || ws.createWebSearch;
  const inst = make({
    getSetting: (name) => (name === 'webSearch' ? { order: [service], keys: service === 'perplexity' ? {} : { [service]: k }, disabled: ws.BACKENDS.filter(b => b !== service), maxResults: 5 } : undefined),
    getProviderKey: (p) => (p === 'perplexity' && service === 'perplexity' ? k : ''),
    getProviderUrl: () => '',   // always Perplexity's official address: a pasted key never goes to an address the install configured
    fetchImpl: deps.fetchImpl,
    spendRefusal: deps.spendRefusal,
    timeoutMs: deps.timeoutMs || 15000,
    log: () => {},
  });
  let r;
  try { r = await inst.search(TEST_QUERY, { maxResults: 5, backend: service }); }
  catch { return { ok: false, reason: 'network', message: WORDS.network(nameOf(service)) }; }
  if (r && Array.isArray(r.results) && r.results.length) return { ok: true, count: r.results.length };
  if (r && r.capText) return { ok: false, reason: 'cap', message: WORDS.cap };
  const tried = (r && Array.isArray(r.tried) ? r.tried : []).filter(t => t && t.backend === service);
  const last = tried[tried.length - 1];
  if (last && /monthly cap/.test(String(last.error || ''))) return { ok: false, reason: 'cap', message: WORDS.cap };
  const reason = last ? reasonOf(last.error) : 'network';
  return { ok: false, reason, message: reason === 'refused' ? WORDS.refused : reason === 'empty' ? WORDS.empty : WORDS.network(nameOf(service)) };
}

/**
 * saveKey(service, key, deps): the paths the hub already uses. brave/serper/tavily: settings.webSearch.keys[service] with the
 * merge of POST /api/websearch/config; perplexity: settings.providers.perplexity.apiKey (the provider key web-search reads).
 * Either way the service leaves settings.webSearch.disabled. key null with service perplexity: only the disabled list changes
 * (the saved provider key stays). deps: { getSetting, updateSettings }.
 */
function saveKey(service, key, deps) {
  if (!SERVICE_IDS.includes(service)) throw new Error('unknown service');
  const cur = deps.getSetting('webSearch') || {};
  const disabled = Array.isArray(cur.disabled) ? cur.disabled : [];
  const patch = {};
  if (service === 'perplexity') {
    if (key) patch.providers = { perplexity: { apiKey: key } };
    if (disabled.includes('perplexity')) patch.webSearch = { ...cur, keys: { ...(cur.keys || {}) }, searxng: { ...(cur.searxng || {}) }, disabled: disabled.filter(b => b !== 'perplexity') };
  } else {
    patch.webSearch = { ...cur, keys: { ...(cur.keys || {}), [service]: key }, searxng: { ...(cur.searxng || {}) }, disabled: disabled.filter(b => b !== service) };
  }
  if (Object.keys(patch).length) deps.updateSettings(patch);
  return true;
}

/**
 * otherPerplexityHost(url) -> '' when url is empty or Perplexity's official address (lib/web-search PERPLEXITY_URL, a trailing
 * slash allowed), else the host the install sends Perplexity requests to (the URL's host only).
 */
function otherPerplexityHost(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const official = new URL(require('./web-search').PERPLEXITY_URL);
  let u;
  try { u = new URL(raw); } catch { return 'an unknown address'; }   // never echo the raw value (it could hold credentials)
  const samePath = u.pathname === '/' || u.pathname === '';
  if (u.protocol === official.protocol && u.host.toLowerCase() === official.host && samePath && !u.search && !u.username && !u.password) return '';
  return u.host || 'an unknown address';
}

// ── Route ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** GET /api/search-setup's answer. deps: { agents, ws, svc, getProviderKey }. */
function setupView(d) {
  const summary = d.ws.summary();
  const needed = needsSearch(d.agents, summary);
  let perplexityKeySaved = false;
  try { perplexityKeySaved = !!(d.getProviderKey && d.getProviderKey('perplexity')); } catch { perplexityKeySaved = false; }
  return {
    needed,
    fallbackOnly: !!summary.fallbackOnly,
    perplexityKeySaved,
    inUse: summary.fallbackOnly ? null : (summary.inUseLabel || summary.inUse || null),
    offer: d.svc.view(needed),
    services: SERVICES.map(s => {
      let configured = false;
      try { configured = !!d.ws.configured(s.id); } catch { configured = false; }
      return { ...s, configured };
    }),
  };
}

/**
 * action: 'get' | 'test-save' | 'offer'. Every action needs an admin's own signed-in browser session (adminSession, the
 * team-setup gate). deps: { adminSession, stillAdmin, agents, ws, svc, body, userId, getSetting, getProviderKey, getProviderUrl,
 * updateSettings, fetchImpl, spendRefusal, log }. stillAdmin() -> true only while the signed-in account (read fresh) is still an
 * admin with a valid session; test-save asks it after the test and before saving. -> { status, body }. A key is never logged or returned.
 */
async function routeSearchSetup(action, d) {
  if (d.adminSession !== true) return { status: 403, body: { error: WORDS.notAdmin } };
  const body = d.body && typeof d.body === 'object' ? d.body : {};
  const log = typeof d.log === 'function' ? d.log : (...a) => console.log(...a);
  if (action === 'get') return { status: 200, body: setupView(d) };
  if (action === 'offer') {
    if (body.choice !== 'not_now' && body.choice !== 'never') return { status: 400, body: { ok: false, error: 'choice: not_now or never' } };
    const rec = d.svc.answer(body.choice, d.userId);
    const needed = needsSearch(d.agents, d.ws.summary());
    return { status: 200, body: { ok: true, offer: d.svc.view(needed, rec) } };
  }
  if (action === 'test-save') {
    const service = typeof body.service === 'string' ? body.service : '';
    if (!SERVICE_IDS.includes(service)) return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.badService } };
    const useProviderKey = body.useProviderKey === true;
    let key;
    if (useProviderKey) {
      if (service !== 'perplexity') return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.badService } };
      try { key = d.getProviderKey('perplexity') || ''; } catch { key = ''; }
      if (!key) return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.noProviderKey } };
    } else {
      key = cleanKey(body.key);
      if (!key) return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.badKey } };
    }
    if (service === 'perplexity') {
      // The test always goes to Perplexity's official address, but a saved key would go wherever the install sends Perplexity
      // requests: another address is refused before anything is sent (a read error counts as another address).
      let host;
      try { host = otherPerplexityHost(typeof d.getProviderUrl === 'function' ? d.getProviderUrl('perplexity') : ''); } catch { host = 'an unknown address'; }
      if (host) return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.otherPerplexityUrl(host) } };
    }
    const r = await testCandidate(service, key, { fetchImpl: d.fetchImpl, spendRefusal: d.spendRefusal, timeoutMs: d.timeoutMs });
    if (!r.ok) {
      log(`[search-setup] ${service} test failed (${r.reason})`);
      return { status: 200, body: { ok: false, reason: r.reason, message: r.message } };
    }
    // Admin rights asked again after the test (it takes seconds) and before anything is saved: fresh user record and session.
    let still = false;
    try { still = typeof d.stillAdmin === 'function' && d.stillAdmin() === true; } catch { still = false; }
    if (!still) {
      log(`[search-setup] ${service} worked but was not saved: the sign-in is no longer an admin's`);
      return { status: 403, body: { error: WORDS.notAdmin } };
    }
    if (service === 'perplexity') {
      // Read again after the test: another admin may have changed Perplexity's address, or the saved key the test used, meanwhile.
      // Either change: nothing is saved and the offer stays as it was.
      let host, same = true;
      try { host = otherPerplexityHost(typeof d.getProviderUrl === 'function' ? d.getProviderUrl('perplexity') : ''); } catch { host = 'an unknown address'; }
      if (useProviderKey) { try { same = (d.getProviderKey('perplexity') || '') === key; } catch { same = false; } }
      if (host || !same) {
        log(`[search-setup] ${service} worked but was not saved: Perplexity settings changed during the test`);
        return { status: 200, body: { ok: false, reason: 'bad_request', message: WORDS.changed } };
      }
    }
    try { saveKey(service, useProviderKey ? null : key, { getSetting: d.getSetting, updateSettings: d.updateSettings }); }
    catch (e) {
      log(`[search-setup] ${service} worked but could not be saved`);
      return { status: 500, body: { ok: false, reason: 'network', message: 'The key works but could not be saved. Try again.' } };
    }
    try { d.svc.markDone(d.userId); } catch { log('[search-setup] the offer state could not be written'); }
    log(`[search-setup] ${service} tested and saved (${r.count} results)`);
    return { status: 200, body: { ok: true, count: r.count, message: WORDS.ok(r.count) } };
  }
  return { status: 404, body: { error: 'not found' } };
}

/**
 * The lead's brief line by the card's own rule (offerView): only while the card would show (needed, not 'never', not within
 * Not now's 24 h) and the state is not 'done'; '' otherwise. offer: the stored record { state, until }; now: a time in ms.
 */
function leadBriefLine({ agents, summary, offer, now = Date.now() } = {}) {
  const needed = needsSearch(agents, summary);
  if (!needed) return '';
  const v = offerView(needed, offer, Number(now) || Date.now());
  if (!v.show || v.state === 'done') return '';
  return "- Web search (mention once to the person you work for, then not again): some agents have only a weak free web search (no search service is set up, only the free DuckDuckGo fallback). A card in your chat lets them add a search key. A key must never be typed into the chat: if they paste one, tell them to use the card or Settings, Web search ([Web search settings](/?websearch=1)) instead.";
}

let singleton = null;
function getOfferStore() { if (!singleton) singleton = createOfferStore(); return singleton; }

module.exports = {
  OWN_SEARCH_PREFIXES, SERVICE_IDS, SERVICES, WORDS, TEST_QUERY, NOT_NOW_MS,
  searchesThroughHub, needsSearch, createOfferStore, getOfferStore, offerView, cleanKey, reasonOf, testCandidate, saveKey, otherPerplexityHost, setupView, routeSearchSetup, leadBriefLine,
};
