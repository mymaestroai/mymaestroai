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

test('never throws: an unreadable state file gives null and a plain error, not an exception', () => {
  const list = [feat('alpha')];
  const { dataDir, store } = mk(list, { existing: true });
  fs.writeFileSync(path.join(dataDir, 'feature-guide.json'), '{ broken');
  assert.equal(store.state(), null);
  assert.equal(store.markTold(['alpha']).ok, false);
  assert.equal(store.markMentioned('alpha', 'no').ok, false);
  assert.deepEqual(G.briefLines({ file: writeFeatures(tmp(), list), dataDir }), [], 'the brief block is left out');
  assert.deepEqual(G.briefLines({ file: path.join(tmp(), 'missing.json') }), []);
});
