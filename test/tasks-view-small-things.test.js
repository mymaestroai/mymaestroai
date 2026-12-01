'use strict';
const test = require('node:test');
const assert = require('node:assert');
const TV = require('../lib/tasks-view');

const W = (o) => TV.researchProgressWords(o);

test('research words: every stage is one plain sentence', () => {
  assert.strictEqual(W({ stage: 'quick', level: 'quick', stageDone: 0, stageTotal: 2, stageLabel: 'searching (0 of 2 helpers)' }), 'Searching: 0 of 2 helpers have reported.');
  assert.strictEqual(W({ stage: 'quick', level: 'quick', stageDone: 0, stageTotal: 1 }), 'Searching: 0 of 1 helper has reported.');
  assert.strictEqual(W({ stage: 'quick', level: 'thorough', stageDone: 0, stageTotal: 2, stageLabel: 'quick pass' }), 'Searching quickly first.');
  assert.strictEqual(W({ stage: 'writing', stageLabel: 'writing the summary' }), 'Writing the summary.');
  assert.strictEqual(W({ stage: 'summary' }), 'Summing up the quick search.');
  assert.strictEqual(W({ stage: 'select' }), 'Choosing the sources to read.');
  assert.strictEqual(W({ stage: 'fetch', stageDone: 3, stageTotal: 8 }), 'Fetching sources: 3 of 8.');
  assert.strictEqual(W({ stage: 'read', stageDone: 2, stageTotal: 5 }), 'Reading sources: 2 of 5.');
  assert.strictEqual(W({ stage: 'synthesis' }), 'Putting the findings together.');
  assert.strictEqual(W({ stage: 'check' }), 'Checking every figure against its source.');
  assert.strictEqual(W({ stage: 'challenge', stageDone: 0, stageTotal: 2 }), 'Review round 1 of 2.');
  assert.strictEqual(W({ stage: 'challenge', stageDone: 1, stageTotal: 2 }), 'Review round 2 of 2.');
  assert.strictEqual(W({ stage: 'document' }), 'Writing the report.');
  assert.strictEqual(W({ stage: 'nonsense', stageLabel: 'x' }), 'Researching.');
  assert.strictEqual(W({}), 'Researching.');
});

test('research words: the lead researcher line has no internal counters', () => {
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'lead: starting' }), 'Lead researcher: starting.');
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'Lead step 3 · 4 sources opened · 2 reads · review round 0' }), 'Lead researcher: step 3, 4 sources opened.');
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'Lead step 5 (ceiling: wall time) · 1 sources opened · 0 reads · review round 1' }), 'Lead researcher: step 5, wrapping up, 1 source opened.');
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'Comparing prices · 6 sources opened · 3 reads · review round 0' }), 'Lead researcher: comparing prices, 6 sources opened.');
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'writing the document' }), 'Writing the report.');
  for (const l of ['Lead step 2 · 3 sources opened · 1 reads · review round 0', 'lead: starting']) {
    const w = W({ stage: 'lead', stageLabel: l });
    assert.ok(!/·|reads/.test(w) && /^[A-Z].*\.$/.test(w), w);
  }
});

test('research words: the Tasks view line and the chat label use them', () => {
  const sdk = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(/label: researchWords\(run\)/.test(sdk) && /label: researchWords\(r\)/.test(sdk));
  assert.ok(!/label: r(un)?\.stageLabel/.test(sdk));
});

const S = TV.withoutProjectPrefix;
test('project prefix: generic one-word titles never strip', () => {
  for (const p of ['Task', 'Tasks', 'Job', 'Research', 'Work', 'Project', 'Untitled', 'task']) {
    assert.strictEqual(S(`${p}: wrap the pipes`, p), `${p}: wrap the pipes`, p);
  }
  assert.strictEqual(S('Task: wrap the pipes', 'Task'), 'Task: wrap the pipes');
});
test('project prefix: a short single word does not strip; a real title does', () => {
  assert.strictEqual(S('Pipes: wrap them', 'Pipes'), 'Pipes: wrap them');
  assert.strictEqual(S('Tasks view: build it', 'Tasks view'), 'Build it');
  assert.strictEqual(S('Plumbing: wrap the pipes', 'Plumbing'), 'Wrap the pipes');
});

test('hidden words: real words with digits are not hashes', () => {
  for (const w of ['defaced1', 'added2024', 'facade12', 'decade2', 'feedback1', 'cafe1234']) {
    assert.strictEqual(TV.hasHiddenWords(`We fixed ${w} today`), false, w);
  }
  assert.strictEqual(TV.briefSentence({ brief: 'Fix the defaced1 and added2024 things.' }), 'Fix the defaced1 and added2024 things.');
});
test('hidden words: commit hashes and ids are hidden', () => {
  for (const h of ['3f99de19', '64345487a', 'ff661898a6084e12846fc92a666be4e1ba37346c', 'd14da947', '64345487', 'ho-d14da947']) {
    assert.strictEqual(TV.hasHiddenWords(`See ${h} for it`), true, h);
  }
  assert.strictEqual(TV.briefSentence({ brief: 'Revert 3f99de19 now.' }), null);
  assert.strictEqual(TV.briefSentence({ brief: 'Look at /tmp/x now.' }), null);
});

test('short commit hashes that start with one or two letters, and a full 40-character hash, are still hidden', () => {
  const tv = require('../lib/tasks-view.js');
  for (const h of ['e0984042', 'a1234567', 'ab123456', 'ff661898a6084e12846fc92a666be4e1ba37346c']) {
    assert.equal(tv.hasHiddenWords('The fix landed in ' + h + ' this morning.'), true, h);
  }
  for (const w of ['added2024', 'facade12', 'cafe1234']) {
    assert.equal(tv.hasHiddenWords('The page was ' + w + ' for the show.'), false, w);
  }
});

test('review r1: the research run the Tasks view gets carries its stage, so an admin reads the same sentence as the chat line', () => {
  const NOW = Date.parse('2026-11-29T15:00:00Z');
  const run = { id: 'dr-00000001', agent: 'lead', question: 'what fits', state: 'running', startedAt: NOW - 600000, project: 'pj-0000aaaa',
    stageLabel: 'searching (1 of 2 helpers)', stageAt: NOW - 60000, stage: 'quick', stageDone: 1, stageTotal: 2, level: 'quick' };
  const d = { handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [run], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), turnProject: () => null, display: (n) => n, icon: () => null, canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: () => null,
    projects: () => [{ id: 'pj-0000aaaa', title: 'Sprinkler timers', summary: 'Find the timers.', person: { key: 'owner', words: 'look it up', at: NOW - 3600000, ref: null }, lead: 'lead', createdAt: NOW - 3600000, updatedAt: NOW - 3600000 }] };
  const p = TV.buildProjects({ viewer: { key: 'owner', isAdmin: true }, deps: d }).projects.find((x) => x.id === 'pj-0000aaaa');
  assert.ok(p, 'the project is listed');
  const it = p.work.find((w) => w.id === 'dr-00000001');
  assert.strictEqual(it.line, 'Searching: 1 of 2 helpers have reported.');
  // the real projection hands these fields over (lib/sdk-chat.js researchTaskRuns)
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const fn = src.slice(src.indexOf('function researchTaskRuns()'), src.indexOf('function researchTaskRuns()') + 900);
  for (const f of ['stage: r.stage', 'stageDone: r.stageDone', 'stageTotal: r.stageTotal', 'level: r.level']) assert.ok(fn.includes(f), f);
});

test('review r1: a hash named as one is hidden whatever its shape; the lead researcher keeps an acronym', () => {
  for (const s of ['Revert commit abcdef1 first.', 'Build from tip fedcba98 today.', 'Check revision abc1234 again.']) assert.strictEqual(TV.hasHiddenWords(s), true, s);
  assert.strictEqual(TV.hasHiddenWords('The page was added2024 for the show.'), false);
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'AWS pricing page · 2 sources opened · 1 reads · review round 0' }), 'Lead researcher: AWS pricing page, 2 sources opened.');
  assert.strictEqual(W({ stage: 'lead', stageLabel: 'Reading the page · 1 source opened' }), 'Lead researcher: reading the page, 1 source opened.');
});
