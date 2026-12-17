'use strict';
// An unreadable lead answer never ends a Thorough run with nothing: drafts in parts (append_draft), a repair prompt, a salvage draft.
// Stand-in spawn functions only: no model or network call.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../lib/research-lead');

const PLAYBOOK = 'PLAYBOOK-TEXT: work carefully and cite every claim.';
const URL_A = 'https://example.org/a';
const TEXT_A = 'Owner survey. Table 6 shows the main result: the new method is preferred 56.4% against 43.6% for the baseline. Sam rated 1,450 comparisons.';
const NOTE_A = 'Note on A: the new method is preferred 56.4% (Table 6, raters, 1,450 comparisons). ' + 'x'.repeat(700) + ' END-OF-NOTE-MARKER';
const CUT_DRAFT = '{"actions":[{"type":"write_draft","markdown":"## Verdict\\nThe new method is preferred in 56.4% of comparisons [S1]. It is a long draft that ran past the li';
const TAIL_START = 'Your last answer could not be read: ';
const STRICT = 'Answer again with ONE JSON object {"actions":[...]}, at most 3 actions, nothing before or after it. If you were writing the draft, send only its first one or two sections with write_draft (under 12,000 characters); add the rest with append_draft in the next steps.';
const SALVAGED_LINE = "This report stopped early: the research lead's answers could not be read twice in a row, so the verdict and findings below were written from the readers' notes in one pass. They were not reviewed, and no figures were checked against the sources.";
const NOTES_ONLY_LINE = "This report stopped early: the lead's answers could not be read twice in a row. The document holds only the readers' notes: no verdict, no claims table, no review.";
const NOT_REVIEWED = "**Not reviewed.** This report was put together from the readers' notes after the research lead's answers could not be read; its claims were not reviewed or checked against the sources.";
const SALVAGE_MD = '## Verdict\nThe new method is preferred over the baseline in the one survey read [S1]. The sample is 1,450 comparisons [S1]. No second source was read.\n\n## Key findings\n- Preferred in 56.4% of comparisons [S1]\n\n## Open points\n- Only one source was read.';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unreadable-test-'));
const A = (...actions) => ({ actions });
const OPEN_READ = A({ type: 'open', url: URL_A, title: 'Survey A' }, { type: 'read', parts: ['S1'], brief: 'Find the main result.' });

// lead: replies by step (an array = one reply per attempt); salvage: a function (task) -> reply, or throws
function env(opts = {}) {
  const dir = tmp();
  const e = { dir, calls: [], prompts: [], salvage: [] };
  const attempts = {};
  e.spawn = async (task, model, label) => {
    e.calls.push({ task, model, label });
    const m = /^Lead step (\d+)/.exec(label);
    if (m) {
      e.prompts.push(task);
      const step = Number(m[1]);
      attempts[step] = (attempts[step] || 0) + 1;
      let r = opts.lead[step - 1];
      if (Array.isArray(r)) r = r[attempts[step] - 1];
      if (r === undefined) throw new Error(`no scripted lead reply for step ${step}`);
      return typeof r === 'string' ? r : JSON.stringify(r);
    }
    if (/^Lead salvage/.test(label)) {
      e.salvage.push(task);
      if (!opts.salvage) throw new Error('no salvage reply');
      return opts.salvage(task);
    }
    if (/^Read N/.test(label)) return NOTE_A;
    throw new Error(`unexpected label ${label}`);
  };
  e.opts = () => ({
    run: { id: 'r1', agent: 'sam', question: 'Is the new method better than the baseline?', subQuestions: ['Which result is the main one?'] },
    firstPass: 'Quick summary: the new method seems better.', findingsText: 'Helper 1 found a table.',
    playbook: PLAYBOOK,
    settings: { topicSearchesMin: 0, sourcesPerSubMin: 0, topNewPerSub: 0, ...(opts.settings || {}) },
    models: { lead: 'lead-m', reader: 'reader-m', readerTop: 'top-m', reviewers: [] },
    deps: {
      spawn: e.spawn,
      search: async () => [],
      fetchSources: async (list) => list.map((x) => (x.url === URL_A ? { url: x.url, title: 'Survey A', ok: true, text: TEXT_A, chars: TEXT_A.length, via: 'html', error: '', partial: false, partialReason: null }
        : { url: x.url, title: x.title, ok: false, text: '', chars: 0, via: '', error: 'HTTP 404' })),
      dir, now: Date.now, isDead: () => false, preparedDate: '2026-11-29',
    },
  });
  return e;
}

// ---------------------------------------------------------------- looksCutOff
test('looksCutOff: a cut-off write_draft JSON is cut off; valid JSON without actions and prose are not', () => {
  assert.strictEqual(L.looksCutOff(CUT_DRAFT), true);
  assert.strictEqual(L.looksCutOff(CUT_DRAFT, L.parseActions(CUT_DRAFT).error), true);
  assert.strictEqual(L.looksCutOff('{"foo":1}'), false);
  assert.strictEqual(L.looksCutOff('{"foo":1}', L.parseActions('{"foo":1}').error), false);
  assert.strictEqual(L.looksCutOff('I think we should search first.'), false);
  assert.strictEqual(L.looksCutOff('I think we should search first.', 'no JSON object found'), false);
  // a readable answer is never cut off
  assert.strictEqual(L.looksCutOff('{"actions":[{"type":"show_draft"}]}'), false);
  // the JSON error alone says so
  assert.strictEqual(L.looksCutOff('x', 'not valid JSON (Unexpected end of JSON input)'), true);
});

// ---------------------------------------------------------------- the repair prompt
test('a cut-off answer gets the repair prompt: the same prompt, "It was cut off" and the 12,000 limit', async () => {
  const e = env({ lead: [[CUT_DRAFT, A({ type: 'write_draft', markdown: '## Verdict\nA plain claim.' }, { type: 'check' })], A({ type: 'finish', summary: 's' })] });
  const res = await L.runLead(e.opts());
  assert.strictEqual(res.ceiling, '');
  const calls = e.calls.filter((c) => /^Lead step 1/.test(c.label));
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[1].task.startsWith(`${calls[0].task}\n\n${TAIL_START}`), 'the same prompt, then the tail');
  assert.ok(calls[1].task.endsWith(`. It was cut off: it was too long. ${STRICT}`), calls[1].task.slice(-500));
  assert.ok(calls[1].task.includes('under 12,000 characters'));
});

// ---------------------------------------------------------------- the salvage draft
test('both answers unreadable: one salvage call on the notes digest (not the step prompt, no JSON); the document has the verdict, "Not reviewed." and the new ceiling line', async () => {
  const e = env({ lead: [OPEN_READ, [CUT_DRAFT, CUT_DRAFT]], salvage: () => SALVAGE_MD });
  const res = await L.runLead(e.opts());
  assert.strictEqual(res.ceiling, 'unreadable answer');
  assert.strictEqual(e.salvage.length, 1, 'one salvage call');
  const sp = e.salvage[0];
  assert.ok(sp.includes('END-OF-NOTE-MARKER') && sp.includes('[S1]') && sp.includes('Survey A'), 'the notes digest with tags and titles');
  assert.ok(sp.includes('Is the new method better than the baseline?') && sp.includes('Which result is the main one?'), 'the question and sub-questions');
  assert.ok(!sp.includes(PLAYBOOK) && !sp.includes('ACTIONS (at most') && !sp.includes('QUICK PASS'), 'not the step prompt');
  assert.ok(!/JSON|"actions"/.test(sp), 'no JSON request');
  assert.ok(sp.includes('## Verdict') && sp.includes('## Key findings') && sp.includes('## Open points') && sp.includes('12,000'));
  assert.ok(res.markdown.includes('## Verdict') && res.markdown.includes('56.4% of comparisons'));
  assert.ok(res.markdown.includes(NOT_REVIEWED));
  assert.ok(res.markdown.includes(SALVAGED_LINE));
  assert.strictEqual(res.summary, SALVAGED_LINE);
  assert.strictEqual(res.counts.salvaged, true);
  assert.strictEqual(res.state.draftVersion, 1);
  const v1 = fs.readFileSync(path.join(e.dir, 'drafts', 'v1.md'), 'utf8');
  assert.ok(v1.startsWith(`${NOT_REVIEWED}\n\n## Verdict`));
  // the salvage call is counted
  assert.strictEqual(res.counts.steps, 3);
  assert.ok(res.counts.replyChars >= SALVAGE_MD.length);
});

test('the notes digest keeps at least 600 characters of every note and stays near 120,000 characters', async () => {
  const big = (i) => `NOTE-${i}-START ` + 'y'.repeat(30000) + ` NOTE-${i}-END`;
  let reads = 0;
  const e = env({ lead: [A({ type: 'open', url: URL_A }, ...Array.from({ length: 6 }, () => ({ type: 'read', parts: ['S1'], brief: 'b' }))), ['garbage', 'more garbage']], salvage: () => SALVAGE_MD });
  const spawn0 = e.spawn;
  e.spawn = async (task, model, label) => (/^Read N/.test(label) ? big(++reads) : spawn0(task, model, label));
  const o = e.opts(); o.deps.spawn = e.spawn;
  await L.runLead(o);
  const sp = e.salvage[0];
  for (let i = 1; i <= 6; i++) assert.ok(sp.includes(`NOTE-${i}-START`), `note ${i} is in the digest`);
  assert.ok(sp.length < 125000, String(sp.length));
});

test('the salvage call fails, or answers JSON: the notes-only document with the "holds only the readers\' notes" line', async () => {
  for (const salvage of [null, () => '{"actions":[]}', () => '   ']) {
    const e = env({ lead: [OPEN_READ, ['garbage', CUT_DRAFT]], salvage });
    const res = await L.runLead(e.opts());
    assert.strictEqual(res.ceiling, 'unreadable answer');
    assert.strictEqual(e.salvage.length, 1);
    assert.strictEqual(res.summary, NOTES_ONLY_LINE);
    assert.ok(res.markdown.includes(`**${NOTES_ONLY_LINE}**`));
    assert.ok(res.markdown.includes('## Survey A') && res.markdown.includes('END-OF-NOTE-MARKER'));
    assert.ok(!res.markdown.includes('Not reviewed.'));
    assert.notStrictEqual(res.counts.salvaged, true);
    assert.strictEqual(res.state.draftVersion, 0);
  }
});

// ---------------------------------------------------------------- append_draft
test('append_draft: refused without a draft; appends to the draft; a later finish works', async () => {
  const P1 = '## Verdict\nThe new method is preferred in 56.4% of comparisons [S1].';
  const P2 = '## Details\nThe raters made 1,450 comparisons [S1].';
  const e = env({
    lead: [
      OPEN_READ,
      A({ type: 'append_draft', markdown: P2 }, { type: 'write_draft', markdown: P1 }, { type: 'append_draft', markdown: P2 }, { type: 'check' }),
      A({ type: 'finish', summary: 'The new method wins.' }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.ok(e.prompts[2].includes('refused: append_draft needs a draft; write_draft first'));
  assert.ok(/\[action 3: append_draft\]\ndraft v2 stored/.test(e.prompts[2]), 'the append stored v2');
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'drafts', 'v2.md'), 'utf8'), `${P1}\n\n${P2}`);
  assert.strictEqual(res.ceiling, '');
  assert.strictEqual(res.summary, 'The new method wins.');
  assert.ok(res.markdown.includes('## Verdict') && res.markdown.includes('## Details'));
});

// r2 (keep a refused draft): changed on purpose: an append with an unread tag is now saved but not accepted (it was refused), so the
// check after it is refused and the next step removes the tag with edit_draft before appending again.
test('append_draft keeps the tag rule and blocks a finish in the same step', async () => {
  const e = env({
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: 'First part [S1].' }, { type: 'append_draft', markdown: 'A claim from an unread source [S9].' }, { type: 'check' }),
      A({ type: 'edit_draft', replace: [{ old: ' [S9]', new: '' }] }, { type: 'append_draft', markdown: 'Second part.' }, { type: 'finish', summary: 's' }),
      A({ type: 'check' }),
      A({ type: 'finish', summary: 's' }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.ok(/\[action 2: append_draft\]\ndraft v2 saved but NOT accepted: it cites sources that were never read: S9/.test(e.prompts[2]));
  assert.ok(/\[action 3: check\]\nrefused: draft v2 is not accepted yet/.test(e.prompts[2]));
  assert.ok(/\[action 3: finish\]\nrefused: finish in a step of its own[^\n]*append_draft/.test(e.prompts[3]));
  assert.strictEqual(res.summary, 's');
});

test('append_draft is allowed in a ceiling step', async () => {
  const e = env({
    settings: { leadSteps: 1 },
    lead: [
      A({ type: 'write_draft', markdown: '## Verdict\nA plain first part.' }),
      A({ type: 'append_draft', markdown: '## More\nA plain second part.' }, { type: 'finish', summary: 'done at the ceiling' }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.strictEqual(res.ceiling, 'steps');
  assert.match(e.prompts[1], /CEILING REACHED: steps/);
  assert.strictEqual(res.summary, 'done at the ceiling');
  assert.ok(res.markdown.includes('A plain first part.') && res.markdown.includes('A plain second part.'));
  assert.strictEqual(res.state.draftVersion, 2);
});

// ---------------------------------------------------------------- the prompt
test('the step prompt has append_draft and the 12,000-character rule', () => {
  const p = L.leadStepPrompt({ run: { question: 'Q' } });
  assert.ok(p.includes('- {"type":"append_draft","markdown":"..."}'));
  assert.ok(p.includes('Keep every answer under about 12,000 characters. Write a long draft in parts: write_draft with the first sections, then append_draft with the next ones, one or two sections per step.'));
  assert.ok(L.ACTION_TYPES.includes('append_draft'));
});

// ================================================================ review round 1
const P1 = '## Verdict\nThe new method is preferred in 56.4% of comparisons [S1].';
const P2 = '## Details\nThe raters made 1,450 comparisons [S1].';
const P3 = '## Limits\nOnly one survey was read.';
const P4 = '## Extra\nA fourth part that never ends.';
const CUT_APPEND = '{"actions":[{"type":"append_draft","markdown":"## Details\\nThe raters made 1,450 compar';
const DRAFT_TAIL = 'A draft is already stored: do not send write_draft again. Send only the next one or two sections with append_draft (under 12,000 characters).';
const STILL_APPENDING = 'The report may be missing its last sections: the run ended at a ceiling while the lead was still adding to it.';

// ---------------------------------------------------------------- 1. the repair tail depends on the draft
test('r1: a cut-off append_draft after a stored draft gets the append_draft repair sentence, not the write_draft one; following it gives both parts', async () => {
  const e = env({
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: P1 }),
      [CUT_APPEND, A({ type: 'append_draft', markdown: P2 }, { type: 'check' })],
      A({ type: 'finish', summary: 'Both parts.' }),
    ],
  });
  const res = await L.runLead(e.opts());
  const calls = e.calls.filter((c) => /^Lead step 3/.test(c.label));
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[1].task.endsWith(`. It was cut off: it was too long. Answer again with ONE JSON object {"actions":[...]}, at most 3 actions, nothing before or after it. ${DRAFT_TAIL}`), calls[1].task.slice(-400));
  assert.ok(!calls[1].task.includes('send only its first one or two sections with write_draft'));
  assert.strictEqual(res.ceiling, '');
  assert.strictEqual(res.summary, 'Both parts.');
  assert.ok(res.markdown.includes('56.4% of comparisons') && res.markdown.includes('The raters made 1,450 comparisons'));
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'drafts', 'v2.md'), 'utf8'), `${P1}\n\n${P2}`);
});

// ---------------------------------------------------------------- 2. a salvage answer counts only with substance
test('r1: salvageHasSubstance: verdict prose of 80+ characters and one key-finding bullet of 20+ characters', () => {
  assert.strictEqual(L.salvageHasSubstance(SALVAGE_MD), true);
  assert.strictEqual(L.salvageHasSubstance('## Verdict'), false);
  assert.strictEqual(L.salvageHasSubstance('## Verdict\nToo short [S1].\n\n## Key findings\n- Preferred in 56.4% of comparisons [S1]'), false);
  assert.strictEqual(L.salvageHasSubstance('## Verdict\n### Sub\n' + 'x'.repeat(100) + '\n## Key findings\n- Preferred in 56.4% of comparisons [S1]'), false, 'prose under a sub-heading is not the verdict');
  const verdict = '## Verdict\nThe new method is preferred over the baseline in the one survey read [S1]. The sample is 1,450 comparisons [S1].';
  assert.strictEqual(L.salvageHasSubstance(`${verdict}\n\n## Key findings\n\n## Open points\n- Only one source was read.`), false);
  assert.strictEqual(L.salvageHasSubstance(`${verdict}\n\n## Key findings\n- short [S1]`), false);
  assert.strictEqual(L.salvageHasSubstance(verdict), false);
  assert.strictEqual(L.salvageHasSubstance(`${verdict}\n\n## Key findings\n* Preferred in 56.4% of comparisons [S1]`), true);
  assert.strictEqual(L.salvageHasSubstance(`${verdict}\n\n## Key findings\n1. Preferred in 56.4% of comparisons [S1]`), true);
});

test('r1: a salvage answer without substance is a failed salvage: notes-only ending, salvaged not set; a proper one is accepted', async () => {
  const verdict = '## Verdict\nThe new method is preferred over the baseline in the one survey read [S1]. The sample is 1,450 comparisons [S1].';
  for (const md of ['## Verdict', `${verdict}\n\n## Key findings\n\n## Open points\n- Only one source was read.`]) {
    const e = env({ lead: [OPEN_READ, ['garbage', CUT_DRAFT]], salvage: () => md });
    const res = await L.runLead(e.opts());
    assert.strictEqual(e.salvage.length, 1);
    assert.strictEqual(res.summary, NOTES_ONLY_LINE, md);
    assert.ok(res.markdown.includes(`**${NOTES_ONLY_LINE}**`) && res.markdown.includes('END-OF-NOTE-MARKER'));
    assert.ok(!res.markdown.includes('Not reviewed.'));
    assert.notStrictEqual(res.counts.salvaged, true);
    assert.strictEqual(res.state.draftVersion, 0);
  }
  const ok = env({ lead: [OPEN_READ, ['garbage', CUT_DRAFT]], salvage: () => SALVAGE_MD });
  const res = await L.runLead(ok.opts());
  assert.strictEqual(res.counts.salvaged, true);
  assert.strictEqual(res.summary, SALVAGED_LINE);
  assert.ok(res.markdown.includes(NOT_REVIEWED) && res.markdown.includes('## Key findings'));
});

// ---------------------------------------------------------------- 3. ceilings and drafts in parts
test('r1: a ceiling step with no draft: write_draft, then append_draft twice, then finish: the document holds all three parts', async () => {
  const e = env({
    settings: { leadSteps: 1 },
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: P1 }),
      A({ type: 'append_draft', markdown: P2 }),
      A({ type: 'append_draft', markdown: P3 }),
      A({ type: 'finish', summary: 'done in parts' }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.strictEqual(e.prompts.length, 5);
  assert.ok(e.prompts[1].includes('\n\nCEILING REACHED: steps. Finish now. If the report is not written yet, send it with write_draft in this step (under 12,000 characters); you then get up to 3 more steps to add the rest with append_draft, then finish.'));
  assert.ok(e.prompts[2].includes('\n\nCEILING REACHED: steps. Extra step 1 of 3: add the next sections with append_draft, or finish.'));
  assert.ok(e.prompts[3].includes('Extra step 2 of 3'));
  assert.ok(e.prompts[4].includes('Extra step 3 of 3'));
  assert.strictEqual(res.ceiling, 'steps');
  assert.strictEqual(res.summary, 'done in parts');
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'drafts', 'v3.md'), 'utf8'), `${P1}\n\n${P2}\n\n${P3}`);
  for (const p of ['56.4% of comparisons', 'The raters made 1,450 comparisons', 'Only one survey was read.']) assert.ok(res.markdown.includes(p), p);
  assert.ok(!res.openPoints.includes(STILL_APPENDING));
});

test('r1: the lead keeps appending past 3 extra steps: the run ends after the 3rd with the "may be missing its last sections" open point', async () => {
  const e = env({
    settings: { leadSteps: 1 },
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: P1 }),
      A({ type: 'append_draft', markdown: P2 }),
      A({ type: 'append_draft', markdown: P3 }),
      A({ type: 'append_draft', markdown: P4 }),
      A({ type: 'append_draft', markdown: '## Never\nNot asked for.' }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.strictEqual(e.prompts.length, 5, 'the ceiling step and 3 extra steps');
  assert.strictEqual(res.ceiling, 'steps');
  assert.strictEqual(res.state.ceilingExtraSteps, 3);
  assert.strictEqual(res.openPoints[0], STILL_APPENDING);
  assert.ok(res.markdown.includes(STILL_APPENDING));
  assert.ok(res.markdown.includes('A fourth part that never ends.') && !res.markdown.includes('Not asked for.'));
  assert.ok(res.markdown.includes('**This report stopped at a ceiling: steps.**'));
});

test('r1: write_draft in an extra ceiling step is refused; a step that stores no part ends the run without the open point', async () => {
  const e = env({
    settings: { leadSteps: 1 },
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: P1 }),
      A({ type: 'write_draft', markdown: '## Replaced\nA whole new draft.' }, { type: 'append_draft', markdown: P2 }),
      A({ type: 'show_draft' }),
      A({ type: 'append_draft', markdown: P3 }),
    ],
  });
  const res = await L.runLead(e.opts());
  assert.strictEqual(e.prompts.length, 4);
  assert.ok(e.prompts[3].includes('[action 1: write_draft]\nrefused: a draft is stored; add to it with append_draft'));
  assert.ok(/\[action 2: append_draft\]\ndraft v2 stored/.test(e.prompts[3]));
  assert.strictEqual(res.state.draftVersion, 2);
  assert.ok(!res.markdown.includes('A whole new draft.') && res.markdown.includes('The raters made 1,450 comparisons'));
  assert.ok(!res.markdown.includes('Only one survey was read.'));
  assert.ok(!res.openPoints.includes(STILL_APPENDING));
});

// ================================================================ r2: keep a draft refused only for citations
const URL_B = 'https://example.org/b';
const TEXT_B = 'Second survey. The second survey agrees with the first one on the main result and reports the same direction of the effect.';
const UNREADABLE_LINE = "This report stopped early: the lead's answers could not be read twice in a row.";
const HOW_TO_FIX = 'Do not send the draft again. Fix it with a small edit_draft: replace each passage that carries those tags, removing the tag (or name the work in plain words without a tag), or read the source first. check, review and finish wait until the draft is accepted.';
const unresolved = (list) => `Some citations were not resolved: the report cited sources that were never read (${list}); those tags were removed and the passages were not checked.`;
// URL_B opens too (the stand-in fetch of env() opens only URL_A)
const withB = (o) => {
  const f = o.deps.fetchSources;
  o.deps.fetchSources = async (list) => (await f(list)).map((r, i) => (list[i].url === URL_B ? { url: URL_B, title: 'Survey B', ok: true, text: TEXT_B, chars: TEXT_B.length, via: 'html', error: '', partial: false, partialReason: null } : r));
  return o;
};
const count = (s, part) => s.split(part).length - 1;

test('r2 replay of the real run: a complete draft citing a waived source, then two unreadable answers: the draft is delivered without the tag, with the "not resolved" open point', async () => {
  const FULL = '## Verdict\nThe new method is preferred in 56.4% of comparisons [S1]. A second survey agrees [S2].\n\n## Details\nThe raters made 1,450 comparisons [S1].';
  const e = env({
    lead: [
      A({ type: 'open', url: URL_A, title: 'Survey A' }, { type: 'open', url: URL_B, title: 'Survey B' }, { type: 'read', parts: ['S1'], brief: 'Find the main result.' }, { type: 'waive', items: ['F2'], reason: 'Off topic for this question.' }),
      A({ type: 'write_draft', markdown: FULL }, { type: 'check' }, { type: 'notebook', append: '## Step 2\nWrote draft v1.' }),
      ['Not JSON at all, sorry.', 'Still not JSON.'],
    ],
  });
  const o = withB(e.opts()); o.firstPass = `Quick: ${URL_A} ${URL_B}`;
  const res = await L.runLead(o);
  assert.ok(/\[action 4: waive\]\n(?!refused)/.test(e.prompts[1]), 'F2 was waived');
  const p = e.prompts[2];
  assert.ok(p.includes(`[action 1: write_draft]\ndraft v1 saved but NOT accepted: it cites sources that were never read: S2 (waived). ${HOW_TO_FIX} `));
  assert.ok(p.includes('[action 2: check]\nrefused: draft v1 is not accepted yet: it cites sources that were never read: S2 (waived). Fix it with edit_draft first.'));
  assert.ok(p.includes(', not accepted: cites S2 (waived) (show_draft for the text)'), 'the step prompt shows the draft state');
  assert.strictEqual(e.prompts.length, 4, 'step 3: the answer and its repair, both unreadable');
  assert.strictEqual(e.salvage.length, 0, 'a draft is stored: no salvage from the notes');
  assert.strictEqual(res.state.draftVersion, 1);
  assert.strictEqual(res.ceiling, 'unreadable answer');
  assert.strictEqual(res.openPoints[0], unresolved('S2 (waived)'));
  assert.ok(res.markdown.includes(unresolved('S2 (waived)')));
  assert.ok(res.markdown.includes('A second survey agrees.') && res.markdown.includes('The raters made 1,450 comparisons'), 'the draft text, minus the bad tag');
  assert.ok(!/agrees \[S2\]/.test(res.markdown));
  assert.ok(res.markdown.includes(UNREADABLE_LINE) && !res.markdown.includes(NOTES_ONLY_LINE), 'the draft ending, not the notes-only one');
  assert.ok(!res.markdown.includes('END-OF-NOTE-MARKER'), 'the notes are not printed as the report');
});

test('r2 write_draft citing an unread source: saved as v1, not accepted; check, review and finish refused; show_draft and the step prompt say so; an edit removing the tag makes it accepted', async () => {
  const NA = 'refused: draft v1 is not accepted yet: it cites sources that were never read: S2 (not opened). Fix it with edit_draft first.';
  const e = env({
    lead: [
      A({ type: 'open', url: URL_A, title: 'Survey A' }, { type: 'open', url: URL_B, title: 'Survey B' }, { type: 'read', parts: ['S1'], brief: 'Find the main result.' }),
      A({ type: 'write_draft', markdown: 'The new method is preferred in most comparisons [S1]. A second survey agrees with it fully [S2].' }, { type: 'check' }, { type: 'review' }, { type: 'finish', summary: 'too early' }),
      A({ type: 'show_draft' }, { type: 'edit_draft', replace: [{ old: ' [S2]', new: '' }] }, { type: 'check' }),
      A({ type: 'finish', summary: 'done' }),
    ],
  });
  const res = await L.runLead(e.opts());
  const p = e.prompts[2];
  assert.ok(new RegExp(`draft v1 saved but NOT accepted: it cites sources that were never read: S2 \\(not opened\\)\\. Do not send the draft again\\.[^\\n]*until the draft is accepted\\. \\d+ characters; \\d+ sentences without a source tag`).test(p));
  assert.ok(p.includes(HOW_TO_FIX));
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'drafts', 'v1.md'), 'utf8'), 'The new method is preferred in most comparisons [S1]. A second survey agrees with it fully [S2].', 'stored as sent');
  assert.strictEqual(count(p, NA), 3, 'check, review and finish are refused');
  assert.ok(p.includes(', not accepted: cites S2 (not opened) (show_draft for the text)'));
  const q = e.prompts[3];
  assert.ok(q.includes('[action 1: show_draft]\n(not accepted: cites sources never read: S2 (not opened))\ndraft v1, '));
  assert.ok(q.includes('[action 2: edit_draft]\ndraft v2 stored; 1 of 1 replacements applied'));
  assert.ok(q.includes('[action 3: check]\ncheck of draft v2'));
  assert.ok(!q.includes(', not accepted: cites'), 'the next step prompt: v2 is accepted');
  assert.deepStrictEqual(res.state.draftUnread, []);
  assert.strictEqual(res.summary, 'done');
  assert.strictEqual(res.ceiling, '');
});

test('r2 append_draft or edit_draft adding an unread tag: stored, not accepted; other refusals store nothing; an unfixed draft at a ceiling ending is delivered without the tag', async () => {
  const e = env({
    settings: { leadSteps: 2 },
    lead: [
      OPEN_READ,
      A({ type: 'write_draft', markdown: '' }, { type: 'write_draft', markdown: `${'x'.repeat(200001)} [S9]` }, { type: 'write_draft', markdown: 'Plain part [S1].' },
        { type: 'append_draft', markdown: 'Added claim [S9].' }, { type: 'edit_draft', replace: [{ old: ' [S9]', new: '' }] },
        { type: 'edit_draft', replace: [{ old: 'Plain part [S1].', new: 'Plain part [S1] and more [S7].' }] }),
      A({ type: 'show_draft' }),
    ],
  });
  const res = await L.runLead(e.opts());
  const p = e.prompts[2];
  assert.ok(p.includes('[action 1: write_draft]\nrefused: write_draft needs a "markdown" string'));
  assert.ok(p.includes('[action 2: write_draft]\nrefused: markdown is longer than 200000 characters'));
  assert.ok(p.includes('[action 3: write_draft]\ndraft v1 stored'));
  assert.ok(/\[action 4: append_draft\]\ndraft v2 saved but NOT accepted: it cites sources that were never read: S9 \(no such source\)\.[^\n]* 17 characters appended; /.test(p));
  assert.ok(p.includes('[action 5: edit_draft]\ndraft v3 stored'));
  assert.ok(p.includes('[action 6: edit_draft]\ndraft v4 saved but NOT accepted: it cites sources that were never read: S7 (no such source).'));
  assert.strictEqual(res.state.draftVersion, 4, 'the empty and the too long one stored nothing');
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'drafts', 'v4.md'), 'utf8'), 'Plain part [S1] and more [S7].\n\nAdded claim.');
  // the ceiling step changed nothing: the run ends with v4 still not accepted
  assert.strictEqual(res.ceiling, 'steps');
  assert.strictEqual(res.openPoints[0], unresolved('S7 (no such source)'));
  assert.ok(res.markdown.includes('and more.') && !res.markdown.includes('[S7]'));
  // the discovery gate is still a refusal that stores nothing
  const g = env({ settings: { topicSearchesMin: 3, leadSteps: 1 }, lead: [A({ type: 'write_draft', markdown: 'A claim [S9].' }), A({ type: 'notebook', append: 'x' })] });
  const gr = await L.runLead(g.opts());
  assert.ok(g.prompts[1].includes('[action 1: write_draft]\nrefused: the first draft waits for discovery.'));
  assert.strictEqual(gr.state.draftVersion, 0);
});

test('r2 the playbook says a draft citing a source never read is saved but not accepted; the step prompt shows "not accepted"', () => {
  const pb = fs.readFileSync(path.join(__dirname, '..', 'lib', 'research-playbook.md'), 'utf8');
  assert.ok(pb.includes('A draft that cites a source never read is saved but not accepted: fix it with edit_draft, never by sending it again.'));
  assert.ok(!pb.includes('never read is refused'));
  const p = L.leadStepPrompt({ run: { question: 'Q' }, draftVersion: 2, draftLength: 900, draftUnread: 'S44 (waived)' });
  assert.ok(p.includes('DRAFT\nversion 2, 900 characters, not accepted: cites S44 (waived) (show_draft for the text)'));
  assert.ok(L.leadStepPrompt({ run: { question: 'Q' }, draftVersion: 2, draftLength: 900 }).includes('DRAFT\nversion 2, 900 characters (show_draft for the text)'));
});

// ================================================================ r3: keep-draft review fixes
const WAIVE_STEP = A({ type: 'open', url: URL_A, title: 'Survey A' }, { type: 'open', url: URL_B, title: 'Survey B' }, { type: 'read', parts: ['S1'], brief: 'Find the main result.' }, { type: 'waive', items: ['F2'], reason: 'Off topic for this question.' });
const FULL_R3 = '## Verdict\nThe new method is preferred in 56.4% of comparisons [S1]. A second survey agrees [S2].\n\n## Details\nThe raters made 1,450 comparisons [S1].';

test('r3-1 salvageLead (a stopped run) applies the citation rule to the draft on disk: the waived tag is removed and the "not resolved" open point comes first; a draft citing only read sources is unchanged', async () => {
  // a run that stops after storing a not-accepted draft (the stand-in lead has no reply for step 3: the run throws)
  const e = env({ lead: [WAIVE_STEP, A({ type: 'write_draft', markdown: FULL_R3 })] });
  const o = withB(e.opts()); o.firstPass = `Quick: ${URL_A} ${URL_B}`;
  await assert.rejects(L.runLead(o), /no scripted lead reply/);
  assert.ok(fs.readFileSync(path.join(e.dir, 'drafts', 'v1.md'), 'utf8').includes('agrees [S2]'), 'stored as sent');
  const s = L.salvageLead({ dir: e.dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.strictEqual(s.openPoints[0], unresolved('S2 (waived)'));
  assert.ok(s.markdown.includes(unresolved('S2 (waived)')));
  // the document renders a kept tag [S<n>] as the link [<n>](url)
  assert.ok(s.markdown.includes('A second survey agrees.') && !s.markdown.includes('[S2]'), s.markdown);
  assert.ok(s.markdown.includes(`comparisons [1](${URL_A})`), 'the read source keeps its tag');
  // a draft citing only read sources: unchanged, no open point about citations
  const g = env({ lead: [OPEN_READ, A({ type: 'write_draft', markdown: 'The new method is preferred in 56.4% of comparisons [S1].' })] });
  await assert.rejects(L.runLead(g.opts()), /no scripted lead reply/);
  const gs = L.salvageLead({ dir: g.dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.ok(gs.markdown.includes(`The new method is preferred in 56.4% of comparisons [1](${URL_A}).`), gs.markdown);
  assert.ok(!gs.openPoints.some((x) => /not resolved/.test(x)) && !gs.markdown.includes('Some citations were not resolved'));
});

test('r3-1 salvageLead: when the state and the source files disagree, a source counts as read only if both say so; an older state without draftUnresolved works', () => {
  const dir = tmp();
  for (const sub of ['drafts', 'notes', 'sources']) fs.mkdirSync(path.join(dir, sub));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    draftVersion: 1,
    sources: [
      { n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: true, ranges: [[0, 10]] },
      { n: 2, url: 'https://two.example/b', title: 'Two', ok: true, chars: 10, read: true, ranges: [[0, 10]] },
    ],
  }));
  // S1: both say ok and the state says read; S2: the file says it has no text; S3: a file only (a stop before the state was saved)
  fs.writeFileSync(path.join(dir, 'sources/S1.json'), JSON.stringify({ n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: false, ranges: [] }));
  fs.writeFileSync(path.join(dir, 'sources/S2.json'), JSON.stringify({ n: 2, url: 'https://two.example/b', title: 'Two', ok: false, chars: 0, read: false, ranges: [] }));
  fs.writeFileSync(path.join(dir, 'sources/S3.json'), JSON.stringify({ n: 3, url: 'https://three.example/c', title: 'Three', ok: true, chars: 10, read: false, ranges: [] }));
  fs.writeFileSync(path.join(dir, 'drafts/v1.md'), 'Claim one [S1]. Claim two [S2]. Claim three [S3].');
  const s = L.salvageLead({ dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.strictEqual(s.openPoints[0], unresolved('S2 (not opened), S3 (opened, never read)'));
  assert.ok(s.markdown.includes('Claim one [1](https://one.example/a). Claim two. Claim three.'), s.markdown);
});

test('r4 salvageLead: a source whose own file is missing never counts as opened, even when the state says it was read', () => {
  const dir = tmp();
  for (const sub of ['drafts', 'notes', 'sources']) fs.mkdirSync(path.join(dir, sub));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    draftVersion: 1,
    sources: [
      { n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: true, ranges: [[0, 10]] },
      { n: 2, url: 'https://two.example/b', title: 'Two', ok: true, chars: 10, read: true, ranges: [[0, 10]] },
    ],
  }));
  fs.writeFileSync(path.join(dir, 'sources/S1.json'), JSON.stringify({ n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: false, ranges: [] }));
  // no sources/S2.json at all
  fs.writeFileSync(path.join(dir, 'drafts/v1.md'), 'Claim one [S1]. Claim two [S2].');
  const s = L.salvageLead({ dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.match(String(s.openPoints[0]), /^Some citations were not resolved: .*S2 \(/, String(s.openPoints[0]));
  assert.ok(!/\[S2\]|\(https:\/\/two\.example\/b\)/.test(s.markdown.split('## Sources')[0]), 'the unbacked tag is removed from the report text');
});

test('r4 salvageLead: a stop after a ceiling-stripped draft file was written but before the state was saved still warns (the version keeps its own record)', () => {
  const dir = tmp();
  for (const sub of ['drafts', 'notes', 'sources']) fs.mkdirSync(path.join(dir, sub));
  // the state is one save behind: it knows v1 only and no stripped citations
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    draftVersion: 1, draftUnresolved: [],
    sources: [{ n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: true, ranges: [[0, 10]] }],
  }));
  fs.writeFileSync(path.join(dir, 'sources/S1.json'), JSON.stringify({ n: 1, url: 'https://one.example/a', title: 'One', ok: true, chars: 10, read: false, ranges: [] }));
  fs.writeFileSync(path.join(dir, 'drafts/v1.md'), 'Claim one [S1]. Claim two [S2].');
  // v2: the ceiling rule stripped [S2]; its own record says so
  fs.writeFileSync(path.join(dir, 'drafts/v2.unresolved.json'), JSON.stringify([{ n: 2, why: 'waived' }]));
  fs.writeFileSync(path.join(dir, 'drafts/v2.md'), 'Claim one [S1]. Claim two.\n\nMore text.');
  const s = L.salvageLead({ dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.strictEqual(s.openPoints[0], unresolved('S2 (waived)'));
  assert.ok(s.markdown.includes('More text.'), 'the newest version is delivered');
});

test('r4 storeDraft writes the version record before its text, with the citations stripped so far', async () => {
  // a ceiling write_draft with an unread tag: v1 and v1.unresolved.json both on disk, the record naming the stripped tag
  const e = env({ settings: { leadSteps: 1 }, lead: [OPEN_READ, A({ type: 'write_draft', markdown: 'The new method is preferred [S1]. Another study says so too [S5].' }, { type: 'finish', summary: 'done' })] });
  await L.runLead(e.opts());
  const rec = JSON.parse(fs.readFileSync(path.join(e.dir, 'drafts', 'v1.unresolved.json'), 'utf8'));
  assert.deepStrictEqual(rec.map((x) => x.n), [5]);
  assert.ok(fs.existsSync(path.join(e.dir, 'drafts', 'v1.md')));
});

test('r3-2 a not-accepted draft citing a waived source, then the ceiling: an unrelated append strips the tag; the finished document names it in the open point', async () => {
  const e = env({
    settings: { leadSteps: 2 },
    lead: [
      WAIVE_STEP,
      A({ type: 'write_draft', markdown: FULL_R3 }),
      A({ type: 'append_draft', markdown: '## Limits\nOnly one survey was read in full.' }),
      A({ type: 'finish', summary: 'done at the ceiling' }),
    ],
  });
  const o = withB(e.opts()); o.firstPass = `Quick: ${URL_A} ${URL_B}`;
  const res = await L.runLead(o);
  assert.ok(e.prompts[2].includes('draft v1 saved but NOT accepted: it cites sources that were never read: S2 (waived).'));
  assert.ok(/\[action 1: append_draft\]\ndraft v2 stored[^\n]*tags removed because those sources were never read: S2 \(waived\)/.test(e.prompts[3]), e.prompts[3]);
  assert.deepStrictEqual(res.state.draftUnread, [], 'v2 is accepted (the ceiling stripped the tag)');
  assert.deepStrictEqual(res.state.draftUnresolved, [{ n: 2, why: 'waived' }]);
  assert.strictEqual(res.ceiling, 'steps');
  assert.strictEqual(res.summary, 'done at the ceiling');
  assert.ok(!res.markdown.includes('[S2]') && res.markdown.includes('A second survey agrees.') && res.markdown.includes('Only one survey was read in full.'));
  assert.strictEqual(res.openPoints[0], unresolved('S2 (waived)'));
  assert.ok(res.markdown.includes(unresolved('S2 (waived)')));
  // saved in the state on disk
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).draftUnresolved, [{ n: 2, why: 'waived' }]);
});

test('r3-2 a ceiling write_draft citing an unread source: the tag is removed and the open point names it; salvageLead of a stopped run keeps the record', async () => {
  const e = env({
    settings: { leadSteps: 1 },
    lead: [OPEN_READ, A({ type: 'write_draft', markdown: 'The new method is preferred [S1]. Another study says so too [S5].' }, { type: 'finish', summary: 'done' })],
  });
  const res = await L.runLead(e.opts());
  assert.strictEqual(res.ceiling, 'steps');
  assert.ok(res.markdown.includes('Another study says so too.') && !res.markdown.includes('[S5]'));
  assert.strictEqual(res.openPoints[0], unresolved('S5 (no such source)'));
  // the same, but the run stops after the ceiling step stored the draft: salvageLead names the stripped tag from the state's record
  const g = env({ settings: { leadSteps: 1 }, lead: [OPEN_READ, A({ type: 'write_draft', markdown: 'The new method is preferred [S1]. Another study says so too [S5].' })] });
  await assert.rejects(L.runLead(g.opts()), /no scripted lead reply/);
  const st = JSON.parse(fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8'));
  assert.deepStrictEqual(st.draftUnresolved, [{ n: 5, why: 'no such source' }]);
  const s = L.salvageLead({ dir: g.dir, question: 'Q?', preparedDate: 'd', reason: 'it stopped' });
  assert.strictEqual(s.openPoints[0], unresolved('S5 (no such source)'));
  assert.ok(!s.markdown.includes('[S5]'));
});
