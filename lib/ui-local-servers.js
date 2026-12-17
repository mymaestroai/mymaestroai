'use strict';
/**
 * ui-local-servers.js — the address of a model server (LM Studio, Ollama, oMLX) and its Test button, shared by Settings
 * (app.js: Settings > Models > Local server addresses) and the first-run page (welcome.html: "A model on this computer").
 * Served as /ui-local-servers.js (public: welcome.html loads it before sign-in; index.html too); Node tests require it.
 *
 *   hubLocalServers.SERVERS                       [{ id, label }] the engines that take an address, in Settings' order
 *   hubLocalServers.TEST_ROUTE / SAVE_ROUTE       the two routes Settings uses (POST /api/settings/test-provider, POST /api/settings)
 *   hubLocalServers.testProvider(payload, fetch)  POST the test; resolves { ok, text } with Settings' words: "OK (n)", "OK",
 *                                                 the server's error, "HTTP <status>", or "Error" when the call itself failed
 *   hubLocalServers.saveAddress(id, url, fetch)   POST { providers: { id: { url } } } to /api/settings; resolves { ok, error }
 *   hubLocalServers.defaults(fetch)               Promise of { id: defaultUrl } from GET /api/settings (never rejects)
 *
 * Both routes are admin-only and validate on the server (http(s) only, no user name or password); nothing is checked or loosened here.
 */
(function (root) {
  const SERVERS = [
    { id: 'lmstudio', label: 'LM Studio' },
    { id: 'ollama', label: 'Ollama' },
    { id: 'omlx', label: 'oMLX (Apple Silicon)' },
  ];
  const TEST_ROUTE = '/api/settings/test-provider';
  const SAVE_ROUTE = '/api/settings';
  const JSON_POST = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) });

  /** The button words for one test answer (the server's { ok, models, error, status }). */
  function testText(data) {
    if (data && data.ok) return data.models ? `OK (${data.models})` : 'OK';
    return (data && data.error) || `HTTP ${data && data.status}`;
  }

  async function testProvider(payload, fetchImpl) {
    const f = fetchImpl || root.fetch;
    try {
      const r = await f(TEST_ROUTE, JSON_POST(payload));
      const data = await r.json();
      return { ok: !!data.ok, text: testText(data), models: data.models };
    } catch (e) {
      return { ok: false, text: 'Error' };
    }
  }

  async function saveAddress(id, url, fetchImpl) {
    const f = fetchImpl || root.fetch;
    try {
      const r = await f(SAVE_ROUTE, JSON_POST({ providers: { [id]: { url: url || '' } } }));
      if (r.ok) return { ok: true };
      let error = `HTTP ${r.status}`;
      try { const j = await r.json(); if (j && j.error) error = j.error; } catch { /* not JSON */ }
      return { ok: false, error };
    } catch (e) {
      return { ok: false, error: 'Could not reach My Maestro AI.' };
    }
  }

  async function defaults(fetchImpl) {
    const f = fetchImpl || root.fetch;
    const out = {};
    try {
      const r = await f(SAVE_ROUTE, { credentials: 'include' });
      const j = await r.json();
      for (const s of SERVERS) out[s.id] = (j && j.providers && j.providers[s.id] && j.providers[s.id].defaultUrl) || '';
    } catch { /* no placeholder then */ }
    return out;
  }

  const api = { SERVERS, TEST_ROUTE, SAVE_ROUTE, testText, testProvider, saveAddress, defaults };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.hubLocalServers = api;
})(typeof window !== 'undefined' ? window : globalThis);
