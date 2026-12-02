'use strict';
// lib/feature-guide: load + validate, the index budget, entry text, search, the stores and newSince. Fixtures use neutral names.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../lib/feature-guide');

const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fg-test-'));
const feat = (id, over = {}) => ({
  id, name: `Thing ${id}`, summary: `Does the ${id} thing`, what: `It does the ${id} thing.`, when: 'When you need it.', cost: 'None.',
  defaults: { new: 'on', existing: 'off' }, where: ['desktop'], ask: 'Ask your Maestro: "Do it."', settings: [], tools: [], pages: [], modules: [],
  added: '2026-01-01', announce: false, ...over,
});
const writeFeatures = (dir, features, version = 1) => { const f = path.join(dir, 'features.json'); fs.writeFileSync(f, JSON.stringify({ version, features })); return f; };
const loadErr = (dir, features, version) => { try { G.load({ file: writeFeatures(dir, features, version) }); return null; } catch (e) { return e.message; } };

// A throwaway install for the production order: the first read of agents.json must seed the feature guide (lib/agents.js).
// The helper copies lib/ and data/agents.example.json; the guide's source, templates/features.json, must come along too.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('feature-guide-fresh-', { copy: ['templates/features.json'] });

test('load: a good file comes back as { version, features }; the shipped file is good', () => {
  const dir = tmp();
  const r = G.load({ file: writeFeatures(dir, [feat('alpha'), feat('beta')]) });
  assert.equal(r.version, 1);
  assert.deepEqual(r.features.map((f) => f.id), ['alpha', 'beta']);
  assert.ok(G.load().features.length >= 2, 'templates/features.json');
});

test('load: bad ids, duplicates, missing fields, unknown where values, long summaries and wording are rejected', () => {
  const dir = tmp();
  assert.match(loadErr(dir, [feat('Bad_Id')]), /kebab-case/);
  assert.match(loadErr(dir, [feat('a')]), /kebab-case/, 'one letter is too short');
  assert.match(loadErr(dir, [feat('same'), feat('same')]), /used twice/);
  const noWhat = feat('alpha'); delete noWhat.what;
  assert.match(loadErr(dir, [noWhat]), /what is missing/);
  assert.match(loadErr(dir, [feat('alpha', { where: ['desktop', 'watch'] })]), /unknown where value "watch"/);
  assert.match(loadErr(dir, [feat('alpha', { summary: 'x'.repeat(91) })]), /summary is longer than 90/);
  assert.equal(loadErr(dir, [feat('alpha', { summary: 'x'.repeat(90) })]), null);
  assert.match(loadErr(dir, [feat('alpha', { summary: 'Ends with a period.' })]), /period/);
  assert.match(loadErr(dir, [feat('alpha', { name: 'n'.repeat(41) })]), /name is longer than 40/);
  assert.match(loadErr(dir, [feat('alpha', { defaults: { new: 'maybe', existing: 'on' } })]), /defaults\.new/);
  assert.match(loadErr(dir, [feat('alpha', { settings: ['setting-1'] })]), /not an OPT id/);
  assert.match(loadErr(dir, [feat('alpha', { added: 'yesterday' })]), /added must be a date/);
  assert.match(loadErr(dir, [feat('alpha', { announce: 'yes' })]), /announce/);
  assert.match(loadErr(dir, [feat('alpha', { what: 'The hub does it.' })]), /says "hub"/);
  assert.match(loadErr(dir, [feat('alpha', { when: 'Note: careful.' })]), /"Note:"/);
  assert.match(loadErr(dir, [feat('alpha', { cost: 'Fine.\n> quoted' })]), /">"/);
  assert.match(loadErr(dir, [feat('alpha')], 2), /version must be 1/);
  const f = path.join(dir, 'broken.json'); fs.writeFileSync(f, '{ not json');
  assert.throws(() => G.load({ file: f }), /features file/);
  assert.throws(() => G.load({ file: path.join(dir, 'missing.json') }));
});

test('load: cached by the file\'s mtime, read again when it changes', () => {
  const dir = tmp();
  const file = writeFeatures(dir, [feat('alpha')]);
  const a = G.load({ file });
  assert.equal(G.load({ file }), a, 'same object while the file is unchanged');
  writeFeatures(dir, [feat('alpha'), feat('beta')]);
  const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later);
  assert.equal(G.load({ file }).features.length, 2);
});

test('indexText: one line per feature, and over the budget the summaries are cut, never a feature dropped', () => {
  const small = [feat('alpha'), feat('beta')];
  assert.equal(G.indexText(small), '- Thing alpha (alpha): Does the alpha thing\n- Thing beta (beta): Does the beta thing');
  const many = Array.from({ length: 60 }, (_, i) => feat(`feature-${i}`, { name: `Feature number ${i}`, summary: 'S'.repeat(90) }));
  const out = G.indexText(many);
  assert.ok(out.length <= G.INDEX_MAX, `${out.length} characters`);
  const lines = out.split('\n');
  assert.equal(lines.length, 60, 'every feature is still there');
  many.forEach((f, i) => assert.ok(lines[i].startsWith(`- ${f.name} (${f.id}): `)));
  assert.ok(lines.some((l) => l.includes('…')), 'summaries were cut');
  // even when the names alone fill the budget, nothing is dropped
  const huge = Array.from({ length: 150 }, (_, i) => feat(`feature-${i}`, { name: 'N'.repeat(40), summary: 'S'.repeat(90) }));
  assert.equal(G.indexText(huge).split('\n').length, 150);
  assert.ok(G.indexText(huge).length <= 150 * 70 + 6000);
  assert.equal(G.indexText([]), '');
});

test('indexText: the owner-said-no marking goes after the summary and counts in the budget', () => {
  const t = G.indexText([feat('alpha'), feat('beta')], { noIds: ['beta'] });
  assert.equal(t.split('\n')[1], '- Thing beta (beta): Does the beta thing (owner said no)');
  const many = Array.from({ length: 80 }, (_, i) => feat(`feature-${i}`, { summary: 'S'.repeat(90) }));
  const out = G.indexText(many, { noIds: many.map((f) => f.id) });
  assert.ok(out.length <= G.INDEX_MAX);
  assert.ok(out.split('\n').every((l) => l.endsWith('(owner said no)')));
});

test('entryText: every field in plain words, and settings carry the record names when records are given', () => {
  const f = feat('alpha', { defaults: { new: 'on', existing: 'off' }, where: ['desktop', 'phone'], settings: ['OPT-0001', 'OPT-0002'], tools: ['change_setting'], pages: ['/changes'], modules: ['oura'] });
  const records = [{ id: 'OPT-0001', name: 'First setting' }];
  const t = G.entryText(f, { records });
  for (const s of ['Thing alpha (alpha)', 'What it does: It does the alpha thing.', 'When it helps: When you need it.', 'Cost or risk: None.',
    'On a new install: on. On an install that already existed: off until you switch it on.', 'Where: the desktop screens, the phone',
    'Ask: Ask your Maestro: "Do it."', 'OPT-0001 First setting; OPT-0002', 'Tools it uses: change_setting', 'Pages: /changes', 'Add-ons: oura']) assert.ok(t.includes(s), s);
  assert.ok(!t.includes('OPT-0002 '), 'an unknown record id stays bare');
  assert.ok(G.entryText(f, { records: { records } }).includes('OPT-0001 First setting'), 'the { records } shape');
  assert.ok(G.entryText(f).includes('OPT-0001; OPT-0002'), 'no records: ids only');
  assert.ok(!G.entryText(feat('beta')).includes('Settings'), 'no settings line when there are none');
});

test('every id in an entry\'s settings list is one change_setting can set (the classOf rule for an admin)', () => {
  // settings-apply is loaded from a throwaway install (test/helpers/isolated-install.js): check() reads data/settings.json,
  // and the real install's data/ must not be touched under the data-guard (the same pattern feature-guide-coverage uses).
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const ISO = makeIsolatedInstall('feature-guide-switchable-');
  const settingsApply = require(path.join(ISO.lib, 'settings-apply'));
  const { features } = G.load();   // the real templates/features.json
  const records = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'settings-records.json'), 'utf8')).records;
  const byId = new Map(records.map((r) => [r.id, r]));
  const bad = [];
  for (const f of features) for (const id of f.settings) {
    const r = byId.get(id);
    if (!r || !G.switchable(r, settingsApply)) bad.push(`${f.id}: ${id}`);
  }
  assert.deepEqual(bad, [], `these settings ids are not switchable by change_setting for an admin (move them to the entry's "screens"): ${bad.join('; ')}`);
});

test('screens: validated like settings (a non-OPT id is rejected) and shown in entryText and toMarkdown', () => {
  const dir = tmp();
  assert.equal(loadErr(dir, [feat('alpha', { screens: [] })]), null, 'an empty screens list is fine');
  assert.equal(loadErr(dir, [feat('alpha')]), null, 'a missing screens list is fine');
  assert.match(loadErr(dir, [feat('alpha', { screens: ['setting-1'] })]), /screens entry "setting-1" is not an OPT id/);
  assert.match(loadErr(dir, [feat('alpha', { screens: 'OPT-0001' })]), /screens must be a list of names/);
  const loaded = G.load({ file: writeFeatures(dir, [feat('alpha', { screens: ['OPT-0001'] })]) });
  assert.deepEqual(loaded.features[0].screens, ['OPT-0001'], 'screens comes back on load');
  assert.deepEqual(G.load({ file: writeFeatures(dir, [feat('alpha')]) }).features[0].screens, [], 'a missing screens is normalized to []');
  const f = feat('alpha', { settings: ['OPT-0001'], screens: ['OPT-0002', 'OPT-0003'] });
  const records = [{ id: 'OPT-0001', name: 'First setting' }, { id: 'OPT-0002', name: 'Second setting' }];
  const t = G.entryText(f, { records });
  assert.ok(t.includes('Settings (change_setting): OPT-0001 First setting'), 'the settings line');
  assert.ok(t.includes("On its screen only (change_setting can't switch these): OPT-0002 Second setting; OPT-0003"), 'the screens line, names where known, bare id where not');
  assert.ok(t.indexOf('Settings (change_setting)') < t.indexOf('On its screen only'), 'the screens line follows the settings line');
  assert.ok(!G.entryText(feat('beta'), { records }).includes('On its screen only'), 'no screens line when there are none');
  assert.ok(G.toMarkdown([f]).includes('- **On its screen:** OPT-0002, OPT-0003'), 'toMarkdown shows the screens line after the settings line');
  assert.ok(G.toMarkdown([f]).indexOf('- **Settings:**') < G.toMarkdown([f]).indexOf('- **On its screen:**'));
  assert.ok(!G.toMarkdown([feat('beta')]).includes('On its screen'), 'toMarkdown: no screens line when there are none');
});

test('search: case-insensitive over id, name, summary, what and when; best first; at most 8', () => {
  const list = [
    feat('alpha', { summary: 'Keeps a copy of your chats' }),
    feat('copier', { name: 'Copier', summary: 'Something else' }),
    feat('gamma', { what: 'Makes a COPY somewhere.' }),
    feat('delta', { when: 'When you want a copy' }),
    feat('zeta'),
  ];
  const ids = G.search(list, 'copy').map((f) => f.id);
  assert.deepEqual(ids, ['alpha', 'gamma', 'delta'], 'summary beats what beats when');
  assert.deepEqual(G.search(list, 'COPIER').map((f) => f.id), ['copier']);
  assert.deepEqual(G.search(list, 'zzzqq'), []);
  assert.deepEqual(G.search(list, ''), []);
  assert.deepEqual(G.search(list, null), []);
  const lots = Array.from({ length: 20 }, (_, i) => feat(`widget-${i}`));
  assert.equal(G.search(lots, 'widget').length, 8);
  assert.deepEqual(G.search(lots, 'widget-3').map((f) => f.id)[0], 'widget-3');
});

test('toMarkdown: title, intro, contents, one section per feature in file order', () => {
  const md = G.toMarkdown([feat('beta', { settings: ['OPT-0001'] }), feat('alpha')]);
  assert.ok(md.startsWith('# What your Maestro can do\n'));
  assert.ok(md.endsWith('\n') && !md.endsWith('\n\n'));
  assert.ok(md.indexOf('## Thing beta') < md.indexOf('## Thing alpha'), 'file order');
  assert.ok(md.includes('- [Thing beta](#thing-beta)'));
  assert.ok(md.includes('- **Settings:** OPT-0001'));
  assert.ok(md.includes('- **Added:** 2026-01-01'));
  assert.ok(!md.includes('Settings:** \n'));
  assert.equal(G.toMarkdown([feat('beta', { settings: ['OPT-0001'] }), feat('alpha')]), md, 'stable');
});

// ── the store ──
const mk = (features, { existing, now } = {}) => {
  const dataDir = tmp();
  if (existing) fs.writeFileSync(path.join(dataDir, 'agents.json'), '[]');
  return { dataDir, store: G.createStore({ dataDir, features: () => features, now: now || (() => new Date('2026-12-02T10:00:00Z')) }) };
};

test('first run on a new install (no agents.json): every id is seen, nothing is new even for announce entries', () => {
  const list = [feat('alpha'), feat('beta', { announce: true })];
  const { dataDir, store } = mk(list, { existing: false });
  const s = store.state();
  assert.deepEqual(s.seen.sort(), ['alpha', 'beta']);
  assert.deepEqual(G.newSince(list, s), []);
  assert.ok(fs.existsSync(path.join(dataDir, 'feature-guide.json')), 'the seed is written');
});

test('first run on an existing install: every id except the announce ones is seen, so only those are new', () => {
  const list = [feat('alpha'), feat('beta', { announce: true }), feat('gamma')];
  const { store } = mk(list, { existing: true });
  const s = store.state();
  assert.deepEqual(s.seen.sort(), ['alpha', 'gamma']);
  assert.deepEqual(G.newSince(list, s).map((f) => f.id), ['beta']);
});

test('the seed is made once: a later feature is not folded into seen by a second read', () => {
  const list = [feat('alpha')];
  const { dataDir, store } = mk(list, { existing: true });
  store.state();
  const later = G.createStore({ dataDir, features: () => [...list, feat('beta', { announce: true })] });
  const s = later.state();
  assert.deepEqual(s.seen, ['alpha']);
  assert.deepEqual(G.newSince([...list, feat('beta', { announce: true })], s).map((f) => f.id), ['beta']);
});

test('newSince: not in seen and not in told; an entry an update added later is new even without announce', () => {
  const list = [feat('alpha', { announce: true }), feat('beta', { announce: true }), feat('gamma')];
  const state = { seen: ['alpha'], told: { beta: 'x' }, mentioned: {} };
  assert.deepEqual(G.newSince(list, state).map((f) => f.id), ['gamma']);
  assert.deepEqual(G.newSince(list, { seen: [], told: { beta: 'x' }, mentioned: {} }).map((f) => f.id), ['alpha', 'gamma']);
  assert.deepEqual(G.newSince(list, { seen: ['alpha', 'gamma'], told: { beta: 'x' }, mentioned: {} }), []);
});

test('an update adds an entry without announce: it is new once, then told', () => {
  const list = [feat('alpha')];
  const { dataDir, store } = mk(list, { existing: true });
  store.state();
  const after = [...list, feat('delta')];
  const s = G.createStore({ dataDir, features: () => after }).state();
  assert.deepEqual(G.newSince(after, s).map((f) => f.id), ['delta']);
  const st2 = G.createStore({ dataDir, features: () => after });
  assert.equal(st2.markTold(['delta']).ok, true);
  assert.deepEqual(G.newSince(after, st2.state()), []);
});

test('markTold and markMentioned are saved with the time; a second store reads them', () => {
  const list = [feat('alpha', { announce: true })];
  const { dataDir, store } = mk(list, { existing: true });
  assert.equal(store.markTold(['alpha']).ok, true);
  assert.equal(store.markMentioned('beta', 'no').ok, true);
  assert.equal(store.markMentioned('gamma', 'maybe').ok, true);
  const s = G.createStore({ dataDir, features: () => list }).state();
  assert.equal(s.told.alpha, '2026-12-02T10:00:00.000Z');
  assert.deepEqual(s.mentioned.beta, { at: '2026-12-02T10:00:00.000Z', answer: 'no' });
  assert.equal(s.mentioned.gamma.answer, '', 'anything but no or yes is kept as no answer');
  assert.deepEqual(G.newSince(list, s), []);
});

test('defaultsText replaces the default line in entryText and toMarkdown', () => {
  const own = 'On a new install the note is written; nothing is switched off.';
  const f = feat('alpha', { defaultsText: own });
  const t = G.entryText(f);
  assert.ok(t.includes(`Default: ${own}`), 'entryText uses the own words');
  assert.ok(!t.includes('On a new install: on'), 'the on/off line is not there');
  const md = G.toMarkdown([f]);
  assert.ok(md.includes(`- **Default:** ${own}`), 'toMarkdown uses the own words');
  assert.ok(!md.includes('On a new install: on'));
  assert.ok(!G.entryText(feat('beta')).includes(own), 'entries without defaultsText keep the on/off line');
});

test('a bad defaultsText is rejected, with a clear problem message', () => {
  const dir = tmp();
  assert.match(loadErr(dir, [feat('alpha', { defaultsText: 'The hub does it.' })]), /defaultsText says "hub"/);
  assert.match(loadErr(dir, [feat('alpha', { defaultsText: 'First.\nSecond.' })]), /defaultsText must be one or two lines/);
  assert.match(loadErr(dir, [feat('alpha', { defaultsText: 'x'.repeat(241) })]), /defaultsText is longer than 240/);
  assert.equal(loadErr(dir, [feat('alpha', { defaultsText: 'x'.repeat(240) })]), null, '240 characters fit');
  assert.equal(loadErr(dir, [feat('alpha', { defaultsText: 'On as notes only.' })]), null, 'a plain sentence is kept');
  assert.match(loadErr(dir, [feat('alpha', { defaultsText: '> quoted' })]), /starts with ">"/);
  assert.match(loadErr(dir, [feat('alpha', { defaultsText: 'Note: careful.' })]), /"Note:"/);
});

test('a name with a newline is rejected', () => {
  const dir = tmp();
  assert.match(loadErr(dir, [feat('alpha', { name: 'Two\nlines' })]), /name must be one line/);
  assert.match(loadErr(dir, [feat('alpha', { name: 'Two\rline' })]), /name must be one line/);
});

test('newSince: an entry id like "constructor" with an empty told is still new', () => {
  const list = [feat('constructor'), feat('alpha')];
  assert.deepEqual(G.newSince(list, { seen: [], told: {}, mentioned: {} }).map((f) => f.id), ['constructor', 'alpha']);
  const s = G.createStore({ dataDir: tmp(), features: () => list }).state();
  assert.deepEqual(G.newSince(list, s), []);
});

test('seedNew: on an empty dir it marks every current feature seen, and never overwrites', () => {
  const list = [feat('alpha'), feat('beta', { announce: true })];
  const { dataDir, store } = mk(list, { existing: false });
  assert.equal(store.seedNew(), true);
  assert.equal(store.seedNew(), false, 'a second call does not write');
  const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'feature-guide.json'), 'utf8'));
  assert.deepEqual(s.seen.sort(), ['alpha', 'beta'], 'every current feature id is seen');
  assert.deepEqual(s.told, {});
  assert.deepEqual(s.mentioned, {});
  assert.deepEqual(G.newSince(list, s), [], 'nothing is new once seeded');
  // a file written beforehand is left alone
  const before = fs.readFileSync(path.join(dataDir, 'feature-guide.json'), 'utf8');
  assert.equal(store.seedNew(), false);
  assert.equal(fs.readFileSync(path.join(dataDir, 'feature-guide.json'), 'utf8'), before, 'the existing file is not overwritten');
});

test('a corrupt state file or a wrong-shape one is moved aside and the state comes back seeded as an existing install', () => {
  const list = [feat('alpha'), feat('beta', { announce: true }), feat('gamma')];
  for (const content of ['{not json', '{"seen":"x"}', '{"told":"nope"}']) {
    const { dataDir, store } = mk(list, { existing: true });
    fs.writeFileSync(path.join(dataDir, 'feature-guide.json'), content);
    const s = store.state();
    assert.deepEqual(s.seen.sort(), ['alpha', 'gamma'], `announce entries are not seen (${content})`);
    assert.deepEqual(G.newSince(list, s).map((f) => f.id), ['beta'], 'the announce entry is new once');
    assert.ok(fs.readdirSync(dataDir).some((f) => f.startsWith('feature-guide.json.corrupt-')), `the bad file was moved aside (${content})`);
    assert.equal(fs.existsSync(path.join(dataDir, 'feature-guide.json')), true, 'a fresh state file is written');
  }
  // null passes typeof === 'object': told/mentioned as null are wrong-shape too
  {
    const { dataDir, store } = mk(list, { existing: true });
    fs.writeFileSync(path.join(dataDir, 'feature-guide.json'), '{"seen":[],"told":null,"mentioned":null}');
    const s = store.state();
    assert.deepEqual(s.seen.sort(), ['alpha', 'gamma'], 'announce entries are not seen (told/mentioned null)');
    assert.deepEqual(G.newSince(list, s).map((f) => f.id), ['beta'], 'the announce entry is new once');
    assert.ok(fs.readdirSync(dataDir).some((f) => f.startsWith('feature-guide.json.corrupt-')), 'the null-shape file was moved aside');
    assert.equal(fs.existsSync(path.join(dataDir, 'feature-guide.json')), true, 'a fresh state file is written');
  }
});

test('writes are atomic: a temp file then a rename, nothing left behind, and a failed write keeps the old file', () => {
  const list = [feat('alpha')];
  const { dataDir, store } = mk(list, { existing: true });
  store.markTold(['alpha']);
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), []);
  const before = fs.readFileSync(path.join(dataDir, 'feature-guide.json'), 'utf8');
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('disk full'); };
  let r;
  try { r = store.markMentioned('alpha', 'no'); } finally { fs.renameSync = realRename; }
  assert.equal(r.ok, false);
  assert.match(r.error, /Couldn't save/);
  assert.equal(fs.readFileSync(path.join(dataDir, 'feature-guide.json'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), [], 'the temp file is removed');
});

test('never throws: when the corrupt file can neither be moved aside nor replaced, the state is null and the error is plain', () => {
  const list = [feat('alpha')];
  const { dataDir, store } = mk(list, { existing: true });
  fs.writeFileSync(path.join(dataDir, 'feature-guide.json'), '{ broken');
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('disk full'); };
  try {
    assert.equal(store.state(), null, 'the seed cannot be written: null, not an exception');
    assert.equal(store.markTold(['alpha']).ok, false);
    assert.equal(store.markMentioned('alpha', 'no').ok, false);
    assert.match(store.markTold(['alpha']).error, /Couldn't read/);
    assert.deepEqual(G.briefLines({ file: writeFeatures(tmp(), list), dataDir }), [], 'the brief block is left out');
  } finally { fs.renameSync = realRename; }
  assert.deepEqual(G.briefLines({ file: path.join(tmp(), 'missing.json') }), []);
});

test('a fresh install: the first read of agents.json marks every feature seen, so nothing is announced as new (agents.js, production order)', () => {
  const agentsSrc = fs.readFileSync(path.join(ISO.inst, 'lib', 'agents.js'), 'utf8');
  assert.match(agentsSrc, /require\('\.\/feature-guide'\)\.createStore\(/);
  assert.strictEqual(fs.existsSync(path.join(ISO.inst, 'data', 'agents.json')), false, 'a fresh install has no agents.json yet');
  assert.strictEqual(fs.existsSync(path.join(ISO.inst, 'data', 'feature-guide.json')), false, 'and no feature guide state yet');
  const agents = require(path.join(ISO.lib, 'agents.js'));
  agents.getAgentsSync();
  assert.strictEqual(fs.existsSync(path.join(ISO.inst, 'data', 'agents.json')), true, 'the first read wrote the default agents');
  const fg = require(path.join(ISO.lib, 'feature-guide.js'));
  const features = fg.load().features;
  assert.ok(features.some((f) => f.announce === true), 'the shipped guide has an announce entry');
  const s = fg.getStore().state();
  const seen = new Set(s.seen);
  for (const f of features) assert.ok(seen.has(f.id), `${f.id} is seen (announce: ${f.announce})`);
  assert.deepEqual(fg.newSince(features, s), [], 'nothing is announced as new');
});
