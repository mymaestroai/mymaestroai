'use strict';
// bc.list(): the effective recommendation is the stored review advice when there is one, else the template's own default;
// recommendSource says which. Every test uses a temp manifest and a temp store, never the real data folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bc = require('../lib/behaviour-changes.js');
const card = require('../lib/feature-card.js');

function setup(entries, state) {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bc-recommend-'));
  const manifestFile = path.join(d, 'manifest.json');
  const stateFile = path.join(d, 'state.json');
  fs.writeFileSync(manifestFile, JSON.stringify({ changes: entries }));
  fs.writeFileSync(stateFile, JSON.stringify({ entries: state }));
  return { d, manifestFile, stateFile };
}
const T = (id, extra) => ({ id, title: id, leadMay: true, summary: 'A plain summary.', costs: 'A cost.', ...extra });
const P = (extra) => ({ state: 'pending', by: 'update', at: '2026-01-01T00:00:00.000Z', ...extra });

test('list: the template default shows when no review advice is stored (recommendSource default)', () => {
  const s = setup([T('alpha', { recommend: 'on', recommendWhy: 'Default why.' }), T('bravo', { recommend: 'off', recommendWhy: 'Off why.' })], { alpha: P(), bravo: P() });
  try {
    const l = bc.list(s);
    assert.deepStrictEqual(l.map((c) => [c.recommend, c.recommendWhy, c.recommendSource]), [['on', 'Default why.', 'default'], ['off', 'Off why.', 'default']]);
    assert.strictEqual(l[0].title, 'alpha');
  } finally { fs.rmSync(s.d, { recursive: true, force: true }); }
});

test('list: stored review advice wins over the template, including its why; recommendSource review', () => {
  const s = setup([T('alpha', { recommend: 'on', recommendWhy: 'Default why.' }), T('bravo', { recommend: 'on', recommendWhy: 'Default b.' })],
    { alpha: P({ recommend: 'off', recommendWhy: 'Review why.', recommendAt: '2026-02-01T00:00:00.000Z' }), bravo: P({ recommend: 'on' }) });
  try {
    const l = bc.list(s);
    assert.deepStrictEqual([l[0].recommend, l[0].recommendWhy, l[0].recommendSource], ['off', 'Review why.', 'review']);
    // review advice without its own sentence: the template's sentence is not borrowed for a different author's advice
    assert.deepStrictEqual([l[1].recommend, l[1].recommendWhy, l[1].recommendSource], ['on', undefined, 'review']);
  } finally { fs.rmSync(s.d, { recursive: true, force: true }); }
});

test('list: an entry with no advice anywhere has no recommendation fields; a bad stored value falls back to the default', () => {
  const s = setup([T('alpha'), T('bravo', { recommend: 'off', recommendWhy: 'Why b.' })], { alpha: P(), bravo: P({ recommend: 'maybe', recommendWhy: 'x' }) });
  try {
    const l = bc.list(s);
    assert.ok(!('recommend' in l[0]) && !('recommendWhy' in l[0]) && !('recommendSource' in l[0]));
    assert.deepStrictEqual([l[1].recommend, l[1].recommendWhy, l[1].recommendSource], ['off', 'Why b.', 'default']);
  } finally { fs.rmSync(s.d, { recursive: true, force: true }); }
});

test('list: an entry missing from the store (pending) still gets the default; existing fields stay', () => {
  const s = setup([T('alpha', { recommend: 'on', recommendWhy: 'Why a.' })], {});
  try {
    const [c] = bc.list(s);
    assert.deepStrictEqual([c.state, c.recommend, c.recommendSource, c.summary], ['pending', 'on', 'default', 'A plain summary.']);
  } finally { fs.rmSync(s.d, { recursive: true, force: true }); }
});

test('card data: recommendation {decision, why} comes from the review advice, else the default, else null', () => {
  const s = setup([T('alpha', { recommend: 'on', recommendWhy: 'Default a.' }), T('bravo', { recommend: 'on', recommendWhy: 'Default b.' }), T('charlie')],
    { alpha: P(), bravo: P({ recommend: 'off', recommendWhy: 'Review b.' }), charlie: P() });
  try {
    const r = card.cardState({ stateFile: s.stateFile, manifestFile: s.manifestFile, now: Date.parse('2026-12-12T12:00:00Z'), deps: { leads: () => [], agents: [] } });
    const g = (id) => r.entries.find((e) => e.id === id).recommendation;
    assert.deepStrictEqual(g('alpha'), { decision: 'on', why: 'Default a.' });
    assert.deepStrictEqual(g('bravo'), { decision: 'off', why: 'Review b.' });
    assert.strictEqual(g('charlie'), null);
  } finally { fs.rmSync(s.d, { recursive: true, force: true }); }
});
