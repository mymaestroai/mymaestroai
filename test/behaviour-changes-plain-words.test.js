'use strict';
// The new-features cards show plain words: every manifest entry has a `summary` (shown in full) and `costs`, no engineering words
// appear in the owner-facing fields, and both renderers (the chat card, lib/feature-card.js, and Settings > For your review,
// lib/ui-review.js) show a summary and its costs in full, with the old first-sentence fallback for an entry without one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const card = require('../lib/feature-card.js');
const R = require('../lib/ui-review.js');

const MANIFEST = path.join(__dirname, '..', 'templates', 'behaviour-changes.json');
const entries = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).changes;
const NOW = Date.parse('2026-12-12T12:00:00Z');

test('plain words: every entry has a non-empty summary (at most 600 characters) and costs', () => {
  assert.ok(entries.length >= 19);
  for (const e of entries) {
    assert.ok(typeof e.summary === 'string' && e.summary.trim().length > 0, `${e.id}: summary`);
    assert.ok(e.summary.length <= 600, `${e.id}: summary is ${e.summary.length} characters`);
    assert.ok(typeof e.costs === 'string' && e.costs.trim().length > 0, `${e.id}: costs`);
  }
});

test('plain words: no tool names, command names, paths or engineering words in the owner-facing fields', () => {
  const banned = [/\b\w+_(lookup|record|agent)\b/, /\b[a-z]+_[a-z_]+\b/, /--force/, /\/dev\//, /bash -c/, /key arguments/, /computed programs/, /guidance line/, /\bhub\b/i,
    /\binstructions\b/i, /\bmanifest\b/i, /\bparse\b/i, /\bJSON\b/, /\bAPI\b/, /\btokens?\b/i, /\bprompts?\b/i];
  for (const e of entries) {
    for (const [k, v] of Object.entries(e)) {
      if (k === 'check' || k === 'id' || typeof v !== 'string') continue;
      for (const re of banned) assert.ok(!re.test(v), `${e.id}.${k} matches ${re}: ${(re.exec(v) || [])[0]}`);
    }
  }
});

// The file ships to every install: card text must not name an agent of one particular install, so a capitalised word in the
// middle of a sentence must be a generic product or interface word, and none of the example install's agent names may appear.
const GENERIC_CAPITALS = new Set(['Maestro', 'Challenger', 'Scout', 'Builder', 'Researcher', 'Create', 'Yes', 'No', 'Always', 'Never',
  'Stop', 'Make', 'Tasks', 'Changes', 'Turn', 'Leave', 'Ask', 'Settings', 'Claude', 'ChatGPT', 'GitHub', 'Cost',
  'AI', 'Set', 'Team']);

function midSentenceCapitals(text) {
  const found = [];
  const re = /[A-Za-z][A-Za-z]*/g;
  let m;
  while ((m = re.exec(text))) {
    const word = m[0];
    if (!/^[A-Z]/.test(word)) continue;
    const before = text.slice(0, m.index);
    if (before.length && /[A-Za-z0-9]$/.test(before)) continue; // not the start of a word (cannot happen with this pattern, kept for safety)
    const startOfSentence = /(^|[.!?:]\s+|\(\d\)\s+)$/.test(before); // a numbered point "(2) When ..." also starts a sentence
    const afterOpeningQuote = /(^|[\s(])["'‘“]$/.test(before);
    if (startOfSentence || afterOpeningQuote) continue;
    found.push(word);
  }
  return found;
}

test('plain words: capitalised words inside a sentence are generic, never an agent of a particular install', () => {
  const names = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'agents.example.json'), 'utf8'))
    .flatMap((a) => [a.name, a.display]).filter((n) => typeof n === 'string' && n.toLowerCase() !== 'maestro');
  for (const e of entries) {
    for (const [k, v] of Object.entries(e)) {
      if (k === 'check' || k === 'id' || typeof v !== 'string') continue;
      for (const w of midSentenceCapitals(v)) assert.ok(GENERIC_CAPITALS.has(w), `${e.id}.${k} has the capitalised word "${w}" in the middle of a sentence`);
      for (const n of names) assert.ok(!new RegExp(`\\b${n}\\b`, 'i').test(v), `${e.id}.${k} names the agent "${n}"`);
    }
  }
  // The checker itself: a name in the middle of a sentence is caught, a sentence start and a quoted title are not.
  assert.deepStrictEqual(midSentenceCapitals('Your lead can Ask Hazel. Then Hazel replies: Fine. Use "Set up" and \'Your team\'.'), ['Ask', 'Hazel', 'Hazel']);
});

test('plain words: the three newest entries read as the owner asked', () => {
  const by = (id) => entries.find((e) => e.id === id);
  assert.strictEqual(by('command-check-by-action').title, "Fewer false alarms from the safety check on agents' commands");
  assert.match(by('command-check-by-action').summary, /reboot-plan\.txt/);
  assert.match(by('command-check-by-action').summary, /sending mail, shutting down the computer or stopping programs, are still blocked/);
  assert.strictEqual(by('verified-figures-guidance').title, 'Your agents use one shared list of checked figures');
  assert.strictEqual(by('consult-ask-back').title, 'Agents can ask each other one quick question');
  assert.match(by('consult-ask-back').costs, /15 minutes \(30 if the helper was busy/);
  assert.strictEqual(by('team-boards').title, 'Agents can keep shared notes for a team');
  assert.strictEqual(by('team-boards').recommend, 'on');
});

test('chat card: an entry with a summary shows the summary and the costs in full', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'plain-words-'));
  try {
    const manifestFile = path.join(dir, 'manifest.json');
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ changes: [
      { id: 'plain-one', title: 'Plain one', leadMay: true, summary: 'First plain sentence. Second plain sentence. Third one.', costs: 'A short cost. And a second cost sentence.', on: 'On text. More on.', changes: 'Changes text. More.' },
      { id: 'old-one', title: 'Old one', leadMay: true, on: 'Old on text. More on.', changes: 'Old changes. More.', costs: 'Old cost. And more cost.' },
      { id: 'old-two', title: 'Old two', leadMay: true, changes: 'Only changes. More.', costs: 'Only cost. More cost.' },
    ] }));
    fs.writeFileSync(stateFile, JSON.stringify({ entries: {
      'plain-one': { state: 'pending', by: 'update', at: '2026-01-01T00:00:00.000Z' },
      'old-one': { state: 'pending', by: 'update', at: '2026-01-01T00:00:00.000Z' },
      'old-two': { state: 'pending', by: 'update', at: '2026-01-01T00:00:00.000Z' },
    } }));
    const r = card.cardState({ stateFile, manifestFile, now: NOW, deps: { leads: () => [], agents: [] } });
    const get = (id) => r.entries.find((e) => e.id === id);
    assert.strictEqual(get('plain-one').summary, 'First plain sentence. Second plain sentence. Third one.');
    assert.strictEqual(get('plain-one').cost, 'A short cost. And a second cost sentence.');
    assert.strictEqual(get('old-one').summary, 'Old on text.');
    assert.strictEqual(get('old-one').cost, 'Old cost.');
    assert.strictEqual(get('old-two').summary, 'Only changes.');
    assert.strictEqual(get('old-two').cost, 'Only cost.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('chat card: every shipped entry shows its whole summary and its whole costs', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'plain-words-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    const r = card.cardState({ stateFile, manifestFile: MANIFEST, now: NOW, deps: { leads: () => [], agents: [] } });
    assert.strictEqual(r.entries.length, entries.length);
    for (const e of entries) {
      const shown = r.entries.find((x) => x.id === e.id);
      assert.strictEqual(shown.summary, e.summary.trim(), e.id);
      assert.strictEqual(shown.cost, e.costs.trim(), e.id);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Settings > For your review: an entry with a summary shows the summary and the costs in full; the old shapes keep the first sentence', () => {
  const pend = (id, extra) => ({ id, state: 'pending', title: `Feature ${id}`, ...extra });
  const r = R.build({ changes: { changes: [
    pend('plain-one', { summary: 'First plain sentence. Second plain sentence. Third one.', costs: 'A short cost. And a second cost sentence.', on: 'On text. More on.', changes: 'Changes text. More.' }),
    pend('old-one', { on: 'Old on text. More on.', changes: 'Old changes. More.', costs: 'Old cost. And more cost.' }),
    pend('old-two', { changes: 'Only changes. More.', costs: 'Only cost. More cost.' }),
  ] }, now: NOW });
  const get = (id) => r.features.find((f) => f.id === id);
  assert.strictEqual(get('plain-one').text, 'First plain sentence. Second plain sentence. Third one.');
  assert.strictEqual(get('plain-one').cost, 'A short cost. And a second cost sentence.');
  assert.strictEqual(get('old-one').text, 'Old on text.');
  assert.strictEqual(get('old-one').cost, 'Old cost.');
  assert.strictEqual(get('old-two').text, 'Only changes.');
  assert.strictEqual(get('old-two').cost, 'Only cost.');
});

test('Settings > For your review: every shipped entry shows its whole summary and its whole costs', () => {
  const r = R.build({ changes: { changes: entries.map((e) => ({ ...e, state: 'pending' })) }, now: NOW });
  assert.strictEqual(r.features.length, entries.length);
  for (const e of entries) {
    const f = r.features.find((x) => x.id === e.id);
    assert.strictEqual(f.text, e.summary.replace(/\s+/g, ' ').trim(), e.id);
    assert.strictEqual(f.cost, e.costs.replace(/\s+/g, ' ').trim(), e.id);
  }
});

// Every entry carries the hub's own advice: recommend 'on' | 'off' and one plain sentence of at most 200 characters (the no-jargon and
// no-install-name rules above already run over every string field, recommendWhy included).
test('recommendation: every entry has recommend on|off and a plain recommendWhy of at most 200 characters', () => {
  for (const e of entries) {
    assert.ok(['on', 'off'].includes(e.recommend), `${e.id}: recommend is ${e.recommend}`);
    assert.ok(typeof e.recommendWhy === 'string' && e.recommendWhy.trim().length > 0, `${e.id}: recommendWhy`);
    assert.ok(e.recommendWhy.length <= 200, `${e.id}: recommendWhy is ${e.recommendWhy.length} characters`);
    assert.ok(/[.!?]$/.test(e.recommendWhy), `${e.id}: recommendWhy ends as a sentence`);
    assert.ok(!/\n/.test(e.recommendWhy), `${e.id}: one line`);
  }
});

test('recommendation: the shipped defaults reach the card data and the review rows when no review advice is stored', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'plain-words-'));
  try {
    const r = card.cardState({ stateFile: path.join(dir, 'state.json'), manifestFile: MANIFEST, now: NOW, deps: { leads: () => [], agents: [] } });
    for (const e of entries) assert.deepStrictEqual(r.entries.find((x) => x.id === e.id).recommendation, { decision: e.recommend, why: e.recommendWhy }, e.id);
    const rv = R.build({ changes: { changes: entries.map((e) => ({ ...e, state: 'pending' })) }, now: NOW });
    for (const e of entries) assert.deepStrictEqual(rv.features.find((x) => x.id === e.id).recommendation, { decision: e.recommend, why: e.recommendWhy }, e.id);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
