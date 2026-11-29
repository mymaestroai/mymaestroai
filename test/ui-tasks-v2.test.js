'use strict';
// The Tasks view, version 2 (lib/ui-tasks.js): grouped by state, one row anatomy, Easel's words (tasks-view-2 note), stable refreshes.
// String-render tests like test/ui-tasks.test.js, plus a small fake DOM for the in-place update.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();   // local time, so the test holds in any zone
const NOW = at(15, 31);
const DAY = at(0, 0);
const MIN = 60000;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

let n = 0;
const row = (o = {}) => ({
  id: 'r' + (++n), kind: 'hand_off', agent: { name: 'studio', display: 'Studio', icon: '\u{1F4D2}' }, title: 'Fix the printer setup',
  state: 'working', mine: true, source: 'You asked', askedAt: at(14, 51), startedAt: at(14, 53), endedAt: null, eta: null,
  statusLine: 'Comparing driver versions', statusFrom: null, statusAt: at(15, 29), question: null, answerTarget: null, reason: null,
  queuedBehind: null, words: null, asker: null, links: { status: false, report: false }, helping: 0, children: [], ...o,
});
const view = (rows, comingUp = [], extra = {}) => ({ ok: true, v: 2, now: NOW, dayStart: DAY, rows, comingUp, ...extra });
const ALL_OPEN = { 'sec:waiting': true, 'sec:working': true, 'sec:queued': true, 'sec:coming': true, 'sec:today': true, 'sec:earlier': true };
const rowsIn = (html) => [...html.matchAll(/<li class="tv-row[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
const sectionOf = (html, key) => { const i = html.indexOf('data-sec="' + key + '"'); if (i < 0) return ''; const j = html.indexOf('<section', i + 1); return html.slice(i, j < 0 ? undefined : j); };

function fixture() {
  const kids = [
    row({ id: 'k1', agent: { name: 'harbor', display: 'Harbor' }, title: 'Check the driver list', statusLine: 'Comparing versions', statusAt: NOW - MIN }),
    row({ id: 'k2', agent: { name: 'scout', display: 'Scout' }, title: 'Find the scanner', state: 'queued', queuedBehind: 'Starts when Harbor finishes' }),
    row({ id: 'k3', state: 'done', endedAt: at(15, 2), title: 'List the printers', children: [row({ id: 'g1', title: 'Grandchild piece', state: 'done', endedAt: at(15, 0) })] }),
  ];
  return view([
    row({ id: 'w1', state: 'waiting_you', question: 'Two quotes need your date of birth. May I use the one in your profile?', answerTarget: { agent: 'ledger', requestId: 'q-7' }, statusAt: NOW - 12 * MIN, agent: { name: 'ledger', display: 'Ledger' } }),
    row({ id: 'w2', state: 'waiting_you', question: 'Tuesday or Thursday?', statusAt: NOW - 3 * MIN }),
    row({ id: 'a1', helping: 2, children: kids, statusFrom: 'Harbor', statusLine: 'Comparing driver versions', eta: { at: at(15, 10), late: true }, words: 'Please fix the printer setup', links: { status: true, report: true } }),
    row({ id: 'a2', title: 'Write the thank-you notes', statusLine: 'Drafting note 4 of 11', statusAt: NOW - 40 * MIN, startedAt: at(13, 29) }),
    row({ id: 'a3', title: 'Find a plumber', statusAt: NOW - 2 * MIN, eta: { at: at(15, 41), late: false } }),
    row({ id: 'q1', state: 'queued', title: 'Set up the label printer', queuedBehind: 'Starts when Studio finishes “Fix the printer setup”', askedAt: at(15, 12) }),
    row({ id: 'd1', state: 'done', endedAt: at(15, 20) }),
    row({ id: 'f1', state: 'failed', endedAt: at(14, 10), reason: 'Could not sign in to the bank site.', agent: { name: 'ledger', display: 'Ledger' } }),
    row({ id: 's1', state: 'stopped', endedAt: at(13, 0) }),
    row({ id: 'e1', state: 'done', endedAt: at(15, 41, 28) }),
  ], [
    { id: 'c1', agent: { name: 'ledger', display: 'Ledger', icon: null }, title: 'Daily spending summary', dueAt: at(18, 0), source: 'scheduled' },
    { id: 'c2', agent: { name: 'tiller', display: 'Tiller', icon: null }, title: 'Morning brief', dueAt: at(7, 30, 30), source: 'scheduled' },
  ]);
}

test('sections in order with top-level counts; children are never counted', () => {
  const h = T.render(fixture(), { open: ALL_OPEN });
  const t = text(h);
  const heads = ['Waiting for you (2)', 'Working now (3)', 'Queued (1)', 'Coming up (2)', 'Finished today (3)', 'Earlier (1)'];
  const idx = heads.map((w) => t.indexOf(w));
  assert.ok(idx.every((i) => i >= 0), 'every header drawn: ' + JSON.stringify(idx));
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'in the note\'s order');
  assert.doesNotMatch(t, /Working now \((4|5|6|7)\)/, 'three children under a1 do not add to Working now');
});

test('the summary line: pressable counts that match the headers, jumping to their sections', () => {
  const h = T.render(fixture());
  const sum = h.slice(h.indexOf('<nav class="tv-sum"'), h.indexOf('</nav>'));
  assert.equal(text(sum).trim(), '2 waiting for you 3 working 1 queued 3 finished today');
  for (const k of ['waiting', 'working', 'queued', 'today']) assert.match(sum, new RegExp('<button[^>]*data-tv-jump="' + k + '"'));
  assert.match(sum, /class="tv-btn tv-jump tv-jwait" data-tv-jump="waiting"/, 'waiting is in the waiting colour');
  // a part with zero is left out, except working, which reads "nothing working"
  const quiet = T.render(view([row({ state: 'done', endedAt: at(15, 0) })]));
  const qs = text(quiet.slice(quiet.indexOf('<nav'), quiet.indexOf('</nav>'))).trim();
  assert.equal(qs, 'nothing working 1 finished today');
});

test('which sections show and which are open by default', () => {
  const h = T.render(fixture());
  for (const [k, on] of [['waiting', true], ['working', true], ['queued', true], ['coming', false], ['today', false], ['earlier', false]]) {
    assert.match(h, new RegExp('data-tv="sec:' + k + '" aria-expanded="' + on + '"'), k);
  }
  const only = T.render(view([row({ id: 'x1' })]));
  assert.doesNotMatch(only, /data-sec="waiting"|data-sec="queued"|data-sec="coming"|data-sec="today"|data-sec="earlier"/, 'empty sections are left out');
  const none = T.render(view([row({ state: 'done', endedAt: at(15, 0) })]));
  assert.match(text(none), /Working now \(0\) Nothing is being worked on right now\./, 'Working now stays with its empty line');
  const empty = text(T.render(view([])));
  assert.match(empty, /Nothing is being worked on right now\. Ask an agent for something and it shows up here\./);
});

test('every row has exactly one chip, a sign and a word, from the six', () => {
  const want = { working: '⏳ Working', waiting_you: '❓ Waiting for you', queued: '◷ Queued', done: '✓ Done', failed: '✕ Failed', stopped: '■ Stopped' };
  for (const [state, words] of Object.entries(want)) {
    const h = T.render(view([row({ id: 'c', state, endedAt: state === 'done' || state === 'failed' || state === 'stopped' ? at(15, 0) : null })]), { open: ALL_OPEN });
    const chips = [...h.matchAll(/<span class="tv-chip [^"]*"><span aria-hidden="true">([^<]*)<\/span> ([^<]*)<\/span>/g)];
    assert.equal(chips.length, 1, state + ': one chip');
    assert.equal(chips[0][1] + ' ' + chips[0][2], words, state);
    assert.equal((h.match(/class="tv-chip /g) || []).length, 1, state + ': nothing else is drawn as a chip');
  }
  assert.doesNotMatch(SRC, /'Running'|'Late'|'Paused'/, 'no seventh chip word');
});

test('line 1: the agent leads, "+N helping" from helping, the expand mark is a button with aria-expanded', () => {
  const h = T.render(view([row({ id: 'p', helping: 3 })]));
  assert.match(h, /<span class="tv-agent">Studio<\/span><span class="tv-plus">\+3 helping<\/span>/);
  assert.match(h, /<button type="button" class="tv-btn tv-exp" data-tv="p" aria-expanded="false"/);
  assert.doesNotMatch(T.render(view([row({ helping: 0 })])), /helping/);
});

test('line 3 per state', () => {
  const l = (o) => T.line3(row(o), NOW);
  assert.equal(l({ state: 'waiting_you', question: 'Tuesday or Thursday?' }).text, 'Asks: “Tuesday or Thursday?”');
  assert.equal(l({ statusLine: 'Reading the second quote' }).text, 'Reading the second quote');
  assert.equal(l({ statusFrom: 'Harbor', statusLine: 'Comparing driver versions' }).text, 'Harbor: Comparing driver versions');
  assert.equal(l({ statusLine: null }).text, 'Started. No progress reported yet.');
  assert.equal(l({ kind: 'consult', statusLine: null, source: 'asked by Atlas' }).text, 'Answering Atlas');
  assert.equal(l({ state: 'queued', queuedBehind: '2 tasks ahead of it for Quill' }).text, '2 tasks ahead of it for Quill');
  assert.equal(l({ state: 'failed', reason: 'The bank asked for a code.' }).text, 'The bank asked for a code.');
  assert.equal(l({ state: 'done' }), null);
  assert.equal(l({ state: 'stopped' }), null);
  assert.doesNotMatch(T.render(view([row({ state: 'done', endedAt: at(15, 0), statusLine: 'old line' })]), { open: ALL_OPEN }), /tv-l3/, 'Done has no line 3');
});

test('line 4 per state: time words, sources, actions', () => {
  const w = (o) => { const r = T.line4(row(o), NOW); return { s: r.parts.map((p) => p.text).join(' · '), warn: r.parts.filter((p) => p.warn).map((p) => p.text), action: r.action }; };
  assert.equal(w({ statusAt: NOW - 2 * MIN, eta: { at: at(15, 41), late: false } }).s, 'updated 2 min ago · expected about 3:41 PM');
  assert.equal(w({ statusAt: NOW - 20000 }).s, 'updated just now');
  assert.equal(w({ statusAt: NOW - 2 * MIN, source: 'started by Atlas' }).s, 'started by Atlas · updated 2 min ago');
  assert.equal(w({ statusAt: NOW - 2 * MIN, source: 'scheduled', mine: false }).s, 'scheduled · updated 2 min ago');
  assert.equal(w({ state: 'queued', askedAt: at(15, 12) }).s, 'asked 3:12 PM');
  assert.equal(w({ state: 'done', endedAt: at(15, 41), startedAt: null }).s, 'finished 3:41 PM');
  assert.equal(w({ state: 'stopped', endedAt: at(14, 10) }).s, 'stopped 2:10 PM');
  const f = w({ state: 'failed', endedAt: at(14, 10) });
  assert.equal(f.s, 'failed 2:10 PM');
  assert.deepEqual(f.action, { label: 'Open chat →', chat: 'studio', request: '' });
  const q = w({ state: 'waiting_you', statusAt: NOW - 12 * MIN, answerTarget: { agent: 'ledger', requestId: 'q-7' } });
  assert.equal(q.s, 'waiting 12 min');
  assert.deepEqual(q.action, { label: 'Answer →', chat: 'ledger', request: 'q-7' });
  assert.equal(w({ state: 'waiting_you', statusAt: at(14, 15) }).s, 'waiting since 2:15 PM', 'after an hour');
  assert.equal(w({ state: 'done', endedAt: at(15, 41, 28), startedAt: null }).s, 'finished Nov 28, 3:41 PM', 'earlier days carry the date');
  assert.equal(w({ state: 'done', endedAt: at(15, 41), startedAt: at(14, 51) }).s, 'finished 3:41 PM · took 50 min');
  // the rendered action opens the answer target's chat
  const h = T.render(view([row({ state: 'waiting_you', answerTarget: { agent: 'ledger', requestId: 'q-7' } })]));
  assert.match(h, /<button type="button" class="tv-btn tv-act" data-tv-chat="ledger" data-tv-req="q-7">Answer →<\/button>/);
  const fh = T.render(view([row({ state: 'failed', endedAt: at(15, 0) })]));
  assert.match(fh, /data-tv-chat="studio">Open chat →<\/button>/, 'a failed row today shows (folded section) with its action');
});

test('late: only once now is more than 5 minutes past eta.at; the warning comes first and replaces "expected about"', () => {
  const w = (etaAt) => T.line4(row({ statusAt: NOW - MIN, eta: { at: etaAt, late: false } }), NOW);
  assert.equal(w(NOW - 5 * MIN).parts[0].warn, false, 'exactly 5 min: not yet late');
  assert.match(w(NOW - 5 * MIN).parts.map((p) => p.text).join(' · '), /expected about/);
  const late = w(at(15, 10));
  assert.deepEqual(late.parts.map((p) => p.text), ['⚠ Late: was expected 3:10 PM', 'updated 1 min ago']);
  assert.equal(late.parts[0].warn, true);
  // the server's own flag does not decide it: the page's rule does
  assert.equal(T.line4(row({ eta: { at: NOW + 10 * MIN, late: true } }), NOW).parts.some((p) => p.warn), false);
});

test('stale: working and no update for more than 30 minutes; "No update for N min" first, then "started"', () => {
  const w = (ago) => T.line4(row({ statusAt: NOW - ago, startedAt: at(13, 29) }), NOW).parts;
  assert.equal(w(30 * MIN).some((p) => p.warn), false, 'exactly 30 min: not yet');
  assert.deepEqual(w(40 * MIN).map((p) => p.text), ['⚠ No update for 40 min', 'started 1:29 PM']);
  assert.equal(w(40 * MIN)[0].warn, true);
  assert.deepEqual(w(70 * MIN).map((p) => p.text)[0], '⚠ No update for 1 h 10 min');
  // both warnings: late first, then no update, both before the source
  const both = T.line4(row({ statusAt: NOW - 40 * MIN, eta: { at: at(15, 10) }, source: 'started by Atlas' }), NOW).parts.map((p) => p.text);
  assert.deepEqual(both.slice(0, 3), ['⚠ Late: was expected 3:10 PM', '⚠ No update for 40 min', 'started by Atlas']);
  // a queued or done row is never stale
  assert.equal(T.line4(row({ state: 'queued', statusAt: NOW - 90 * MIN }), NOW).parts.some((p) => p.warn), false);
  // rendered: warnings bold (tv-warn), every part unbreakable (tv-p)
  const h = T.render(view([row({ statusAt: NOW - 40 * MIN })]));
  assert.match(h, /<span class="tv-p tv-warn">⚠ No update for 40 min<\/span>/);
  assert.match(T.CSS, /\.tv-p \{ white-space: nowrap; \}/, 'no time is split across lines');
});

test('order in Working now: no update first, then late, then asked by the person, agent-started, scheduled; newest asked first', () => {
  const d = view([
    row({ id: 'sched', mine: false, source: 'scheduled', askedAt: at(15, 0) }),
    row({ id: 'agent', mine: false, source: 'started by Atlas', askedAt: at(15, 0) }),
    row({ id: 'mineOld', askedAt: at(14, 0) }),
    row({ id: 'mineNew', askedAt: at(15, 0) }),
    row({ id: 'late', eta: { at: at(15, 0) }, askedAt: at(15, 20) }),
    row({ id: 'stale', statusAt: NOW - 45 * MIN, mine: false, source: 'scheduled' }),
  ]);
  assert.deepEqual(T.layout(d).working.map((r) => r.id), ['stale', 'late', 'mineNew', 'mineOld', 'agent', 'sched']);
  assert.deepEqual(rowsIn(T.render(d)), ['stale', 'late', 'mineNew', 'mineOld', 'agent', 'sched']);
});

test('Finished today: newest first; folded, today\'s failed rows stay visible, the header adds "N failed", the rest behind "Show N more"', () => {
  const d = fixture();
  const folded = T.render(d);
  const sec = sectionOf(folded, 'today');
  assert.match(text(sec), /Finished today \(3\) · 1 failed/);
  assert.match(sec, /<span class="tv-failn">1 failed<\/span>/);
  assert.deepEqual(rowsIn(sec), ['f1'], 'only the failed row while folded');
  assert.match(sec, /data-tv="sec:today">Show 2 more<\/button>/);
  const open = sectionOf(T.render(d, { open: { 'sec:today': true } }), 'today');
  assert.deepEqual(rowsIn(open), ['d1', 'f1', 's1'], 'newest first');
  assert.doesNotMatch(open, /Show \d+ more/);
  // no failures: nothing drawn while folded, and no "failed" in the header
  const calm = sectionOf(T.render(view([row({ id: 'd9', state: 'done', endedAt: at(15, 0) })])), 'today');
  assert.deepEqual(rowsIn(calm), []);
  assert.doesNotMatch(calm, /failed/);
  // a failed row from an earlier day is in Earlier, not pinned
  const old = T.render(view([row({ id: 'fo', state: 'failed', endedAt: at(10, 0, 28) })]));
  assert.doesNotMatch(old, /data-sec="today"/);
  assert.deepEqual(rowsIn(old), [], 'Earlier is folded');
});

test('Earlier: folded, then 20 at a time with "Show 20 more"', () => {
  const many = Array.from({ length: 45 }, (_, i) => row({ id: 'old' + i, state: 'done', endedAt: at(10, 0, 28) - i * MIN }));
  const d = view(many);
  assert.deepEqual(rowsIn(T.render(d)), []);
  assert.match(text(T.render(d)), /Earlier \(45\)/);
  const first = T.render(d, { open: { 'sec:earlier': true } });
  assert.equal(rowsIn(first).length, 20);
  assert.equal(rowsIn(first)[0], 'old0', 'newest first');
  assert.match(first, /data-tv-more="earlier">Show 20 more<\/button>/);
  const third = T.render(d, { open: { 'sec:earlier': true }, shown: { earlier: 40 } });
  assert.equal(rowsIn(third).length, 40);
  assert.match(third, /data-tv-more="earlier">Show 5 more<\/button>/);
  assert.doesNotMatch(T.render(d, { open: { 'sec:earlier': true }, shown: { earlier: 60 } }), /data-tv-more="earlier"/);
});

test('Coming up: folded, one-line rows without a chip, "today" or "tomorrow" and the time, the scheduler link when the page has one', () => {
  const d = fixture();
  assert.match(T.render(d), /data-tv="sec:coming" aria-expanded="false"/);
  assert.doesNotMatch(sectionOf(T.render(d), 'coming'), /tv-cu"/);
  const sec = sectionOf(T.render(d, { open: { 'sec:coming': true } }), 'coming');
  assert.doesNotMatch(sec, /tv-chip/);
  assert.match(text(sec), /Ledger Daily spending summary today 6:00 PM/);
  assert.match(text(sec), /Tiller Morning brief tomorrow 7:30 AM/);
  assert.doesNotMatch(sec, /All scheduled tasks/);
  assert.match(sectionOf(T.render(d, { open: { 'sec:coming': true }, schedule: true }), 'coming'), /data-tv-sched>All scheduled tasks →<\/button>/);
  assert.doesNotMatch(T.render(view([row()])), /data-sec="coming"/, 'none due: no section');
});

test('an opened row: title and line 3 in full, who asked and their words, started and kind, work under it, links as text', () => {
  const d = fixture();
  const h = T.render(d, { open: { a1: true } });
  const li = h.slice(h.indexOf('data-key="a1"') - 40, h.indexOf('data-key="a3"'));   // Working now: a2 (no update), a1 (late), a3
  assert.match(li, /class="tv-row tv-s-working tv-open" data-key="a1"/);
  assert.match(li, /<div class="tv-title">Fix the printer setup<\/div>/);
  const t = text(li);
  assert.match(t, /You asked Studio at 2:51 PM/);
  assert.match(li, /<q class="tv-words">Please fix the printer setup<\/q>/);
  assert.match(t, /Started 2:53 PM · Handed-off task/);
  assert.match(t, /STATUS available · report available/);
  assert.match(li, /data-tv-chat="studio">Open chat with Studio<\/button>/);
  assert.match(t, /Work under this task \(3\): 1 working · 1 queued · 1 done/);
  // pieces: inside the parent, behind a rule (tv-kids), working first; grandchildren nested again
  const kids = li.slice(li.indexOf('<ul class="tv-kids">'));
  const order = ['k:k1', 'k:k2', 'k:k3'].map((k) => kids.indexOf('data-key="' + k + '"'));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(kids, /data-key="k:k3">[\s\S]*<ul class="tv-kids"><li class="tv-kid" data-key="k:g1">/);
  assert.match(text(kids), /Check the driver list · Comparing versions · updated 1 min ago/);
  assert.match(T.CSS, /\.tv-kids \{[^}]*border-left: 2px solid/);
  assert.match(T.CSS, /\.tv-kid \.tv-agent \{ font-size: calc\(var\(--tv-name\) - 1px\)/, 'one size smaller');
  // folded: none of it
  assert.doesNotMatch(T.render(d), /tv-body|Work under this task/);
});

test('work under a task: five pieces, then "Show N more (all done)"', () => {
  const kids = [row({ id: 'x0' }), ...Array.from({ length: 6 }, (_, i) => row({ id: 'x' + (i + 1), state: 'done', endedAt: at(15, 0) }))];
  const d = view([row({ id: 'big', children: kids, helping: 1 })]);
  const h = T.render(d, { open: { big: true } });
  assert.equal((h.match(/<li class="tv-kid"/g) || []).length, 5);
  assert.match(h, /data-tv-more="kids:big">Show 2 more \(all done\)<\/button>/);
  assert.equal((T.render(d, { open: { big: true }, shown: { 'kids:big': true } }).match(/<li class="tv-kid"/g) || []).length, 7);
  assert.match(text(T.render(d)), /Working now \(1\)/, 'pieces are not counted');
  assert.match(text(T.render(d)), /1 working/);
});

test('stable order: with hold, rows keep the places they had; orderOut reports what was drawn', () => {
  const d1 = view([row({ id: 'm1', askedAt: at(15, 0) }), row({ id: 'm2', askedAt: at(14, 0) })]);
  const out = {};
  T.render(d1, { orderOut: out });
  assert.deepEqual(out.working, ['m1', 'm2']);
  // m2 goes quiet for 40 min: it would sort first, but while held (pointer over the list, or a row open) nothing moves
  const d2 = view([row({ id: 'm1', askedAt: at(15, 0) }), row({ id: 'm2', askedAt: at(14, 0), statusAt: NOW - 40 * MIN }), row({ id: 'm3', askedAt: at(15, 20) })]);
  assert.deepEqual(rowsIn(T.render(d2)), ['m2', 'm3', 'm1']);
  assert.deepEqual(rowsIn(T.render(d2, { hold: out })), ['m1', 'm2', 'm3'], 'held rows stay; a new one comes after them');
});

// ── the browser part: a refresh keeps open rows, folded sections and order (open() / refresh() with a fake box) ──
function harness(answers) {
  const box = { isConnected: true, classList: { add() {} }, addEventListener() {}, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  let i = 0;
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  global.fetch = async () => ({ ok: true, json: async () => answers[Math.min(i++, answers.length - 1)] });
  const realSet = global.setInterval;
  global.setInterval = () => 1;
  const done = () => { T.close(); global.setInterval = realSet; delete global.document; delete global.fetch; };
  return { box, done };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a refresh keeps each row\'s opened state, the sections\' folded state, and the order while the pointer is over the list', async () => {
  const first = view([row({ id: 'u1', askedAt: at(15, 0), statusLine: 'Step one' }), row({ id: 'u2', askedAt: at(14, 0) }), row({ id: 'z', state: 'done', endedAt: at(15, 0) })]);
  const second = view([row({ id: 'u1', askedAt: at(15, 0), statusLine: 'Step two', words: 'My words' }), row({ id: 'u2', askedAt: at(14, 0), statusAt: NOW - 50 * MIN }), row({ id: 'z', state: 'done', endedAt: at(15, 0) })]);
  const { box, done } = harness([first, second, second]);
  try {
    T.open(box, { viewerKey: 'pat' });
    await tick();
    assert.match(box.innerHTML, /Step one/);
    T._state.open.u1 = true;             // the person opened u1
    T._state.open['sec:today'] = true;   // and Finished today
    T._state.pointer = true;             // and the pointer is over the list
    await T.refresh();
    assert.match(box.innerHTML, /Step two/, 'the progress line changed in place');
    assert.match(box.innerHTML, /data-key="u1" data-tv-row="u1"/);
    assert.match(box.innerHTML, /class="tv-row tv-s-working tv-open" data-key="u1"/, 'u1 is still open');
    assert.match(box.innerHTML, /My words/);
    assert.match(box.innerHTML, /data-tv="sec:today" aria-expanded="true"/, 'the section stays open');
    assert.deepEqual(rowsIn(box.innerHTML).slice(0, 2), ['u1', 'u2'], 'u2 went quiet but does not jump under the pointer');
    T._state.pointer = false;
    T._state.open.u1 = false;
    await T.refresh();
    assert.deepEqual(rowsIn(box.innerHTML).slice(0, 2), ['u2', 'u1'], 'once the pointer has left and nothing is open, it moves');
  } finally { done(); }
});

test('in-place update: rows keyed by id keep their nodes; only changed text is touched', () => {
  // a tiny DOM: enough for morphKids (elements with attributes and children, text nodes)
  class Node_ {
    constructor(type, name, value) { this.nodeType = type; this.nodeName = name; this.nodeValue = value; this.childNodes = []; this.attrs = new Map(); }
    get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    insertBefore(n, ref) { const i = this.childNodes.indexOf(n); if (i >= 0) this.childNodes.splice(i, 1); const j = ref ? this.childNodes.indexOf(ref) : -1; if (j < 0) this.childNodes.push(n); else this.childNodes.splice(j, 0, n); return n; }
    removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); return n; }
    cloneNode() { const c = new Node_(this.nodeType, this.nodeName, this.nodeValue); for (const [k, v] of this.attrs) c.attrs.set(k, v); c.childNodes = this.childNodes.map((x) => x.cloneNode(true)); return c; }
  }
  const el = (name, attrs, ...kids) => { const e = new Node_(1, name); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v); e.childNodes = kids; return e; };
  const tx = (s) => new Node_(3, '#text', s);
  const li = (id, line) => el('LI', { 'data-key': id, class: 'tv-row' }, el('DIV', { class: 'tv-l3' }, tx(line)));
  const drawn = el('UL', {}, li('a', 'Step one'), li('b', 'Reading'));
  const nodeA = drawn.childNodes[0], nodeB = drawn.childNodes[1], textA = nodeA.childNodes[0].childNodes[0];
  T._morph(drawn, el('UL', {}, li('a', 'Step two'), li('b', 'Reading')));
  assert.equal(drawn.childNodes[0], nodeA, 'same row node');
  assert.equal(nodeA.childNodes[0].childNodes[0], textA, 'same text node');
  assert.equal(textA.nodeValue, 'Step two');
  T._morph(drawn, el('UL', {}, li('b', 'Reading'), li('c', 'New'), li('a', 'Step two')));
  assert.deepEqual(drawn.childNodes.map((x) => x.getAttribute('data-key')), ['b', 'c', 'a']);
  assert.equal(drawn.childNodes[0], nodeB, 'b moved, not rebuilt');
  assert.equal(drawn.childNodes[2], nodeA);
  T._morph(drawn, el('UL', {}, li('a', 'Step two')));
  assert.deepEqual(drawn.childNodes.map((x) => x.getAttribute('data-key')), ['a']);
});

test('section open state is remembered per person on this device', async () => {
  const store = {};
  global.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const { box, done } = harness([view([row({ id: 'z', state: 'done', endedAt: at(15, 0) })])]);
  try {
    store['tasks-view-sections:pat'] = JSON.stringify({ 'sec:today': true });
    T.open(box, { viewerKey: () => 'pat' });
    await tick();
    assert.match(box.innerHTML, /data-tv="sec:today" aria-expanded="true"/);
    T.open(box, { viewerKey: 'sam' });
    await tick();
    assert.match(box.innerHTML, /data-tv="sec:today" aria-expanded="false"/, 'another person: the default');
  } finally { done(); delete global.localStorage; }
  assert.match(SRC, /localStorage\.setItem\(memKey\(\)/);
});

test('never throws on missing or odd fields', () => {
  assert.doesNotThrow(() => T.render({ ok: true, v: 2 }));
  assert.doesNotThrow(() => T.render({ ok: true, rows: [{}, null, 7, { state: 'failed' }, { state: 'waiting_you', answerTarget: {} }, { children: [null, {}], helping: 'x' }, { eta: {} }], comingUp: [{}, null] }, { open: ALL_OPEN }));
  assert.doesNotThrow(() => T.render({ ok: true, rows: [{ id: 'o', children: [{ children: [{}] }] }] }, { open: { o: true } }));
  assert.doesNotThrow(() => T.line3({}, NOW));
  assert.doesNotThrow(() => T.line4({}, NOW));
  assert.match(text(T.render({ ok: true, now: NOW, rows: [{ id: 'q' }] })), /Agent/, 'no agent: a neutral word, not a crash');
});

test('banned words: never "done by about", "running late", "no estimate yet" or "Other work", in the module or on screen', () => {
  for (const w of [/done by about/i, /running late/i, /no estimate yet/i, /Other work/i]) {
    assert.doesNotMatch(SRC, w, 'module: ' + w);
    assert.doesNotMatch(text(T.render(fixture(), { open: { ...ALL_OPEN, a1: true } })), w, 'screen: ' + w);
  }
  assert.doesNotMatch(text(T.render(fixture(), { open: { ...ALL_OPEN, a1: true } })), /\bhub\b/i);
  assert.ok(!SRC.includes(String.fromCharCode(0xfe0f)) && !SRC.includes(String.fromCharCode(0x200d)), 'no variation selector or joiner in the file');
});

test('the pages set the light and Simple chip colours from the note', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const page of ['index.html', 'mobile.html']) {
    const h = read(page);
    // in Simple's own variable blocks (the looks-vars tests allow colour literals only there)
    const dark = /\n\s*html\.mm-simple \{([^}]*)\}/.exec(h);
    assert.ok(dark, page + ': the Simple block');
    assert.match(dark[1], /--tasks-wait-fg: #c3b3f0; --tasks-wait-bg: rgba\(139,111,214,\.18\);/, page + ': Simple dark waiting colour');
    const light = /\n\s*html\.mm-simple\.mm-light \{([^}]*)\}/.exec(h);
    assert.ok(light, page + ': the Simple light block');
    for (const v of ['--tasks-work-fg: #8a5a00', '--tasks-work-bg: rgba(245,166,35,.20)', '--tasks-wait-fg: #5b46a8', '--tasks-wait-bg: rgba(139,111,214,.16)', '--tasks-idle-fg: #55544c',
      '--tasks-idle-bg: rgba(85,84,76,.10)', '--tasks-done-fg: #0a7d5a', '--tasks-done-bg: rgba(0,211,149,.14)', '--tasks-fail-fg: #c62828', '--tasks-fail-bg: rgba(255,76,76,.12)']) {
      assert.ok(light[1].includes(v), page + ': ' + v);
    }
  }
  // dark: the theme variables the note names, then its literal values
  assert.match(T.CSS, /--tv-work-fg: var\(--tasks-work-fg, var\(--warning\)\); --tv-work-bg: var\(--tasks-work-bg, var\(--working-chip-bg/);
  assert.match(T.CSS, /--tv-wait-fg: var\(--tasks-wait-fg, #8fb4ff\); --tv-wait-bg: var\(--tasks-wait-bg, rgba\(61,123,255,\.18\)\)/);
  assert.match(T.CSS, /--tv-done-fg: var\(--tasks-done-fg, var\(--success\)\)/);
  assert.match(T.CSS, /--tv-idle-fg: var\(--tasks-idle-fg, var\(--text-dim\)\)/);
  assert.match(T.CSS, /--tv-fail-fg: var\(--tasks-fail-fg, #ff7b7b\); --tv-fail-bg: var\(--tasks-fail-bg, rgba\(255,76,76,\.16\)\)/);
  assert.match(T.CSS, /\.tv-row\.tv-s-waiting_you \{ border-color: var\(--tv-wait-fg\); \}/, 'a waiting row has an outline in its colour');
  assert.match(T.CSS, /\.tv-chip \{[^}]*white-space: nowrap/, 'the chip is never cut');
  assert.match(T.CSS, /\.tv-agent \{[^}]*text-overflow: ellipsis/, 'the name is what gets cut');
});
