'use strict';
// P4: the hub-made cards (Teams offer, search-service offer, Set up your team, per-agent model offer, model-upgrade panel) carry a
// default recommendation drawn with hubRecommend.el and marked with hubRecommend.mark, on both pages, with the words kept in
// hubRecommend.DEFAULTS. Source checks plus the pure helpers; the agent card's model offer runs in test/ui-agent-card-basics.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RC = require('../lib/ui-recommend.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('DEFAULTS: the five hub defaults exist, plain words, at most 200 characters, no agent names', () => {
  for (const k of ['modelGroups', 'modelOffer', 'searchOffer', 'teamCard', 'teamOffer']) assert.ok(k in RC.DEFAULTS, k);   // more one-off words are added to the same table (the loop below checks every key)
  for (const [k, entry] of Object.entries(RC.DEFAULTS)) {
    const v = entry && typeof entry === 'object' ? entry.why : entry;   // the older keys are plain strings, the one-off prompts are { choice, why }
    assert.equal(typeof v, 'string', k);
    assert.ok(v.length > 10 && v.length <= RC.WHY_MAX, k);
    assert.doesNotMatch(v, /maestro|harbor|quill|[<>{}]/i, k);
    assert.equal(v, v.replace(/\s+/g, ' ').trim(), k);
  }
  assert.deepEqual(RC.DEFAULTS.teamOffer, { choice: 'Show me the proposal', why: 'It only shows the plan; nothing changes until you approve it.' });
  assert.deepEqual(RC.DEFAULTS.searchOffer, { choice: 'Add a search service', why: "Without one, agents' web searches come back thin or empty." });
  assert.deepEqual(RC.DEFAULTS.teamCard, { choice: 'Create these agents', why: 'Each helper only uses a model when you give it work, and you can remove any of them later.' });
  assert.deepEqual(RC.DEFAULTS.modelOffer, { choice: 'Switch', why: "The suggested model suits this agent's work better." });
  assert.deepEqual(RC.DEFAULTS.modelGroups, { choice: 'Upgrade all agents', why: 'The newer model does the same work better.' });
});

test('oneSentence: the first sentence, cut to 200 characters, else the default', () => {
  assert.equal(RC.oneSentence('It answers better. And it is cheaper.', 'D'), 'It answers better.');
  assert.equal(RC.oneSentence('it answers better', 'D'), 'it answers better');
  assert.equal(RC.oneSentence('', 'D'), 'D');
  assert.equal(RC.oneSentence(null, 'D'), 'D');
  assert.equal(RC.oneSentence('  \n ', 'D'), 'D');
  assert.ok(RC.oneSentence('word '.repeat(80), 'D').length <= 200);
});

const cards = [
  ['app.js', ['hubRecommend.DEFAULTS.teamOffer', 'hubRecommend.DEFAULTS.searchOffer', "'Show me the proposal'", "'Add a search service'"]],
  ['mobile.js', ['hubRecommend.DEFAULTS.teamOffer', 'hubRecommend.DEFAULTS.searchOffer', "'Show me the proposal'", "'Add a search service'"]],
  ['lib/ui-team-card.js', ['hubRecommend.DEFAULTS.teamCard', "'Create these agents'"]],
  ['lib/ui-agent-card-basics.js', ['hubRecommend.DEFAULTS.modelOffer', 'mine.why', "'Switch'"]],
  ['lib/ui-model-offer-groups.js', ['hubRecommend.DEFAULTS.modelGroups', 'yesLabel']],
];
for (const [file, needles] of cards) {
  test(`${file}: draws the recommendation (el), marks the yes button (mark), guarded`, () => {
    const src = read(file);
    assert.match(src, /hubRecommend\.el\(/);
    assert.match(src, /hubRecommend\.mark\(/);
    assert.match(src, /typeof hubRecommend (!==|===) 'undefined'/);
    for (const n of needles) assert.ok(src.includes(n), n);
  });
}

test('the offers do not hard-code the default words (one place: lib/ui-recommend.js)', () => {
  for (const f of ['app.js', 'mobile.js', 'lib/ui-team-card.js', 'lib/ui-agent-card-basics.js', 'lib/ui-model-offer-groups.js']) {
    const src = read(f);
    for (const v of Object.values(RC.DEFAULTS)) {
      const why = v && typeof v === 'object' ? v.why : v;   // the words the offer must not hard-code
      assert.ok(!src.includes(why), f + ': ' + why);
    }
  }
});

test('the yes buttons carry the words the recommendation names (mark matches the trimmed text)', () => {
  class B { constructor(t, a) { this.t = t; this.a = a || {}; this.cls = new Set(); this.at = {}; } get textContent() { return this.t; } getAttribute(k) { return k in this.a ? this.a[k] : null; } setAttribute(k, v) { this.at[k] = v; } removeAttribute(k) { delete this.at[k]; } get classList() { return { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c) }; } }
  const mk = (rec, labels, attr) => { const bs = labels.map((l) => new B(l, attr ? { [attr]: 'x' } : {})); return [bs, RC.mark(bs, rec)]; };
  const [a, hitA] = mk({ choice: 'Show me the proposal', label: 'Show me the proposal', why: '' }, [' Show me the proposal ', 'Not now', "Don't ask again"], 'data-team-offer');
  assert.equal(hitA, a[0]); assert.ok(!a[1].cls.has('mm-recommended'));
  const [, hitB] = mk({ choice: 'Upgrade all 3 agents', label: 'Upgrade all 3 agents', why: '' }, ['Upgrade all 3 agents', 'Dismiss offer']);
  assert.ok(hitB);
});
