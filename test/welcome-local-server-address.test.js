'use strict';
// First-run "A model on this computer": the address field and Test button for a model server on another computer
// reuse Settings' code (lib/ui-local-servers): same words, same test route, same save route.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const welcome = read('welcome.html');
const app = read('app.js');
const LS = require('../lib/ui-local-servers.js');
const access = require('../lib/access');

const fakeFetch = (log, answers) => async (url, init) => {
  log.push({ url, init });
  const a = answers.shift();
  if (a instanceof Error) throw a;
  return { ok: a.ok !== false, status: a.status || 200, json: async () => a.body };
};

test('the first-run step has the address field, its label, hint and a Test button', () => {
  const step = welcome.slice(welcome.indexOf('id="o-local"'), welcome.indexOf('id="ai-go"'));
  assert.ok(step.includes('id="ls-provider"') && step.includes('id="ls-url"') && step.includes('id="ls-test"'));
  assert.ok(step.includes('Local server addresses'));
  assert.ok(step.includes('id="ls-default"'));
  assert.ok(/<button[^>]*id="ls-test"[^>]*>Test<\/button>/.test(step));
});

test('the page loads the shared script before its own code, and it is public like the other first-run scripts', () => {
  const at = welcome.indexOf('<script src="/ui-local-servers.js"></script>');
  assert.ok(at > 0 && at < welcome.indexOf("'use strict';"));
  assert.ok(access.PUBLIC_EXACT.has('/ui-local-servers.js'));
  assert.ok(read('lib', 'static-files.js').includes("['ui-local-servers.js', 'lib/ui-local-servers.js']"));
  assert.ok(read('index.html').includes('<script src="/ui-local-servers.js"></script>'));
});

test('the first-run Test and save go through the shared functions, then look for models again', () => {
  const code = welcome.slice(welcome.indexOf('const LS = window.hubLocalServers'), welcome.indexOf('// <models-select>'));
  assert.ok(code.includes('LS.testProvider(payload)'));
  assert.ok(code.includes('LS.saveAddress(provider, url)'));
  assert.ok(code.includes('await findLocalModels()'));
  assert.ok(code.includes("$('local-find').addEventListener('click', findLocalModels)"));
  assert.ok(!/fetch\(\s*['"`]\/api\/settings/.test(code), 'no second copy of the route calls on this page');
  // the server list uses the three engines Settings lists
  assert.deepStrictEqual(LS.SERVERS.map(s => s.id), ['lmstudio', 'ollama', 'omlx']);
});

test('Settings uses the same shared test call (no inline copy left)', () => {
  const i = app.indexOf('async function testProvider(provider)');
  const body = app.slice(i, app.indexOf('// ── Sidebar resize', i));
  assert.ok(body.includes('hubLocalServers.testProvider(payload)'));
  assert.ok(!body.includes('/api/settings/test-provider'));
  assert.strictEqual(LS.TEST_ROUTE, '/api/settings/test-provider');
  assert.strictEqual(LS.SAVE_ROUTE, '/api/settings');
  // Settings' own Save posts providers.<id>.url to the same route
  assert.ok(app.includes("stSaveFetch('/api/settings'") && app.includes('patch.providers[p.id].url = inp.value'));
});

test('testProvider: Settings\' words for a good test, a refused test, an HTTP error and a failed call', async () => {
  const log = [];
  let r = await LS.testProvider({ provider: 'omlx', url: 'http://192.0.2.10:1234/v1' }, fakeFetch(log, [{ body: { ok: true, models: 3 } }]));
  assert.deepStrictEqual([r.ok, r.text], [true, 'OK (3)']);
  assert.strictEqual(log[0].url, '/api/settings/test-provider');
  assert.strictEqual(log[0].init.method, 'POST');
  assert.deepStrictEqual(JSON.parse(log[0].init.body), { provider: 'omlx', url: 'http://192.0.2.10:1234/v1' });
  r = await LS.testProvider({ provider: 'ollama' }, fakeFetch([], [{ body: { ok: true } }]));
  assert.strictEqual(r.text, 'OK');
  r = await LS.testProvider({ provider: 'ollama' }, fakeFetch([], [{ body: { ok: false, error: 'HTTP 404' } }]));
  assert.deepStrictEqual([r.ok, r.text], [false, 'HTTP 404']);
  r = await LS.testProvider({ provider: 'ollama' }, fakeFetch([], [{ body: { ok: false, status: 502 } }]));
  assert.strictEqual(r.text, 'HTTP 502');
  r = await LS.testProvider({ provider: 'ollama' }, fakeFetch([], [new Error('down')]));
  assert.deepStrictEqual([r.ok, r.text], [false, 'Error']);
});

test('saveAddress posts the provider address to the settings route and reports the server\'s refusal', async () => {
  const log = [];
  let r = await LS.saveAddress('lmstudio', 'http://198.51.100.7:1234/v1', fakeFetch(log, [{ body: { ok: true } }]));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(log[0].url, '/api/settings');
  assert.deepStrictEqual(JSON.parse(log[0].init.body), { providers: { lmstudio: { url: 'http://198.51.100.7:1234/v1' } } });
  r = await LS.saveAddress('lmstudio', 'ftp://203.0.113.5', fakeFetch([], [{ ok: false, status: 400, body: { error: 'providers.lmstudio.url must be a web address starting with http:// or https://' } }]));
  assert.deepStrictEqual([r.ok, r.error.slice(0, 22)], [false, 'providers.lmstudio.url']);
});

test('defaults reads each server\'s default address from the settings route', async () => {
  const d = await LS.defaults(fakeFetch([], [{ body: { providers: { lmstudio: { defaultUrl: 'http://localhost:1234/v1' }, ollama: { defaultUrl: 'http://localhost:11434/v1' } } } }]));
  assert.deepStrictEqual(d, { lmstudio: 'http://localhost:1234/v1', ollama: 'http://localhost:11434/v1', omlx: '' });
});

test('the routes it calls stay admin-only (nothing loosened)', () => {
  assert.strictEqual(access.classifyRoute('/api/settings/test-provider', 'POST').kind, 'admin');
  assert.strictEqual(access.classifyRoute('/api/settings', 'POST').kind, 'admin');
});
