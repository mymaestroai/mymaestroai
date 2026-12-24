'use strict';
// "More official sites" (Settings > Tools and connections > Web search and fetch): the route that saves it, the field on the
// page, and its settings record. The route's own code is cut out of server.js and run against a throwaway install's settings
// and lib/verified-figures; the page's saveWebSearch is cut out of app.js and run with stand-ins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('figure-sites-setting-');
const settings = require(path.join(ISO.lib, 'settings'));
const figures = require(path.join(ISO.lib, 'verified-figures'));

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js');
const server = read('server.js');
const cut = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} ... ${to}`);
  return src.slice(a, b);
};

const AsyncFunction = (async () => {}).constructor;
const routeSrc = cut(server, "if (pathname === '/api/websearch/config'", "if (pathname === '/api/websearch/test'");
const route = new AsyncFunction('pathname', 'req', 'res', 'readBody', 'jsonResponse', 'hubSettings', 'ws', 'wf', 'require', routeSrc);
async function post(body) {
  const out = { cleared: 0 };
  await route('/api/websearch/config', { method: 'POST' }, out, async () => JSON.stringify(body),
    (res, status, data) => Object.assign(res, { status, data }), settings,
    { BACKENDS: ['brave', 'duckduckgo'], ENV_KEYS: {}, status: async () => ({}) },
    { clearCache: () => { out.cleared++; }, status: async () => ({}) },
    (m) => require(path.join(ISO.inst, m)));
  return out;
}

test('route: saves the cleaned list, keeps other verifiedFigures values, and GET /api/settings carries it', async () => {
  settings.updateSettings({ verifiedFigures: { other: 1 } });
  const r = await post({ officialSites: ['  Example.ORG ', 'www.example.com', 'example.org'] });
  assert.equal(r.status, 200);
  const saved = settings.getSetting('verifiedFigures');
  assert.deepEqual(saved.sites, figures.cleanSites(['  Example.ORG ', 'www.example.com', 'example.org']));
  assert.ok(saved.sites.includes('example.org'));
  assert.equal(saved.other, 1);
  assert.deepEqual(settings.getForUI().verifiedFigures, saved);
});

test('route: a bad entry or a non-list is refused with 400 and nothing is saved', async () => {
  await post({ officialSites: ['example.org'], order: ['brave'], fetch: { jina: false } });
  const before = JSON.stringify([settings.getSetting('verifiedFigures'), settings.getSetting('webSearch'), settings.getSetting('webFetch')]);
  for (const bad of [['example.com', 'not a host'], 'example.com', null]) {
    const r = await post({ officialSites: bad, order: ['duckduckgo'], fetch: { jina: true } });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.data.ok, false);
    assert.ok(r.data.error);
    assert.equal(r.cleared, 0);
    assert.equal(JSON.stringify([settings.getSetting('verifiedFigures'), settings.getSetting('webSearch'), settings.getSetting('webFetch')]), before);
  }
  assert.match((await post({ officialSites: ['localhost'] })).data.error, /localhost/);
});

test('route: an absent list is left alone; an empty one is saved as none', async () => {
  await post({ officialSites: ['example.org'] });
  assert.equal((await post({ order: ['brave'] })).status, 200);
  assert.deepEqual(settings.getSetting('verifiedFigures').sites, ['example.org']);
  await post({ officialSites: [] });
  assert.deepEqual(settings.getSetting('verifiedFigures').sites, []);
});

test('route: the default list while nothing is saved is not saved; another saved list is replaced by it; an empty list is saved', async () => {
  const key = settings.getSetting('verifiedFigures');
  delete settings.get().verifiedFigures;
  try {
    assert.equal((await post({ officialSites: ['floridarevenue.com'] })).status, 200);
    assert.equal(settings.getSetting('verifiedFigures'), undefined, 'a list equal to the default is left unsaved');
    settings.updateSettings({ verifiedFigures: { sites: ['example.org'] } });
    assert.equal((await post({ officialSites: ['floridarevenue.com'] })).status, 200);
    assert.deepEqual(settings.getSetting('verifiedFigures').sites, ['floridarevenue.com'], 'saved as the default list');
    assert.equal((await post({ officialSites: [] })).status, 200);
    assert.deepEqual(settings.getSetting('verifiedFigures').sites, [], 'saved as empty');
  } finally {
    if (key !== undefined) settings.updateSettings({ verifiedFigures: key });
    else delete settings.get().verifiedFigures;
  }
});

test('page: the row, its label and hint, and both field lists', () => {
  assert.match(app, /<div class="st-row" style="flex-wrap:wrap;row-gap:6px"><label style="flex-basis:150px" for="st-wf-sites">More official sites<\/label><input type="text" id="st-wf-sites" value="\$\{esc\(/);
  assert.ok(app.includes('Figures your agents check must come from an official page. Government sites always count (.gov, .mil, state and national government addresses). Add others here, separated by commas.'));
  assert.ok(app.indexOf('id="st-wf-sites"') > app.indexOf('id="st-wf-jina"'));
  assert.match(cut(app, 'async function saveWebSearch(', '\n'.concat('      const state')), /savePoint\(\[[^\]]*'st-wf-sites'/);
  assert.match(app, /label: 'Web search and fetch', fields: \(\) => \[[^\]]*'st-wf-sites'/);
});

test('page: the default shown is DEFAULT_SITES', () => {
  const m = app.match(/const DEFAULT_OFFICIAL_SITES = (\[[^\]]*\]);/);
  assert.ok(m);
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), figures.DEFAULT_SITES);
});

test('page: Save sends the split list; a 400 shows the reason and keeps the typed text', async () => {
  const src = cut(app, 'async function saveWebSearch(', 'async function tryWebSearch(');
  const els = {};
  const el = (id) => (els[id] = els[id] || { value: '', checked: false, textContent: '' });
  const typed = ' a.example.org, b.example.org;c.example.org\n bad ,, ';
  el('st-wf-sites').value = typed;
  let sent, markedSaved = 0;
  const save = new Function('document', 'dialogGuard', 'stSaveFetch', 'loadWebSearchStatus', `${src}\nreturn saveWebSearch;`)(
    { getElementById: el }, { savePoint: () => () => { markedSaved++; }, markLoaded() {} },
    async (url, init) => { sent = JSON.parse(init.body); return { ok: false, status: 400, json: async () => ({ ok: false, error: 'bad entry: bad' }) }; },
    () => {});
  assert.equal(await save(), 'bad entry: bad');
  assert.deepEqual(sent.officialSites, ['a.example.org', 'b.example.org', 'c.example.org', 'bad']);
  assert.equal(els['st-ws-state'].textContent, 'bad entry: bad');
  assert.equal(els['st-wf-sites'].value, typed);
  assert.equal(markedSaved, 0);
});

test('record: OPT-1124 sits after OPT-0490 and is in the baseline', () => {
  const all = JSON.parse(read('templates/settings-records.json'));
  const list = Array.isArray(all) ? all : all.records;
  const i = list.findIndex((r) => r.id === 'OPT-1124');
  assert.equal(list[i - 1].id, 'OPT-0490');
  const r = list[i];
  assert.equal(r.storedAs, 'settings.verifiedFigures.sites');
  for (const [k, v] of Object.entries({ kind: 'setting', who: 'admin', lead: 'confirm', restart: false, danger: 'care', scope: 'install', home: 'Settings > Tools and connections' })) assert.equal(r[k], v, k);
  assert.deepEqual(r.anchors, [{ surface: 'desktop', selector: '#st-wf-sites' }]);
  assert.ok(JSON.parse(read('templates/feature-guide-baseline.json')).records.includes('OPT-1124'));
});

test('Private addresses shows the real default (nobody) while nothing is saved', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(src, /'st-wf-private', \[\['none', 'nobody \(default\)'\][^\n]*wfc\.allowPrivate \|\| 'none'\)/);
  const { createWebFetch } = require('../lib/web-fetch');
  assert.strictEqual(createWebFetch({ getSetting: () => undefined }).config().allowPrivate, 'none');
});
