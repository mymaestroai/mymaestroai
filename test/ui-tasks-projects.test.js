'use strict';
// The Tasks view v3 (lib/ui-tasks.js): projects, drawn like the approved mock (share/maestro/tasks-projects-mock/mock.html) with the
// words and rules of the layout note (share/maestro/design/tasks-projects/note.md). String-render tests, plus a fake box for the
// browser part (Refresh feedback, rows held in their section, links, the phone class).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();   // local time, so the test holds in any zone
const NOW = at(7, 0);
const DAY = at(0, 0);
const MIN = 60000;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\s ]+/g, ' ');
const rowsIn = (html) => [...html.matchAll(/<li class="tv-row[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
const sectionOf = (html, key) => { const i = html.indexOf('data-sec="' + key + '"'); if (i < 0) return ''; const j = html.indexOf('<section', i + 1); return html.slice(i, j < 0 ? undefined : j); };
const rowOf = (html, id) => { const i = html.indexOf('data-key="' + id + '"'); if (i < 0) return ''; const j = html.indexOf('<li class="tv-row', i + 1); const k = html.indexOf('</section>', i); return html.slice(i, j < 0 ? k : Math.min(j, k)); };

const LEAD = { name: 'lead', display: 'Lead', icon: '\u{1F3BC}' };
let n = 0;
const item = (o = {}) => ({ id: 'it' + (++n), kind: 'Task', agent: { name: 'helper', display: 'Helper', icon: null }, state: 'working', title: 'A piece of work',
  line: 'Comparing driver versions', lineAt: NOW - MIN, endedAt: null, dueAt: null, resumed: 0, ...o });
const proj = (o = {}) => ({
  id: 'pj-' + (++n), title: 'Fix the printer setup', what: 'The printer at home prints again.', lead: LEAD, helping: 0, state: 'working',
  line: { label: 'Now:', text: 'Helper is comparing driver versions.' }, lineAt: NOW - 2 * MIN, eta: null, waitingSince: null,
  startedAt: at(5, 0), endedAt: null, person: { name: 'Owner', words: 'Please fix the printer', at: at(4, 58), own: true },
  who: ['Lead', 'Helper'], link: null, work: [], ...o,
});
const view = (projects, housekeeping = [], extra = {}) => ({ ok: true, v: 3, now: NOW, dayStart: DAY, projects, housekeeping, ...extra });
const waiting = (o = {}) => proj({ state: 'waiting_you', line: { label: 'Needs your answer:', text: 'The plan has 4 steps. Approve step 0, a survey booking at $180? It is the cheapest of the three quotes and it can be booked for Thursday.' },
  waitingSince: NOW - 12 * MIN, link: { kind: 'question', agent: 'lead', turnId: null, requestId: 'q-7' }, ...o });
const done = (o = {}) => proj({ state: 'done', line: { label: 'Result:', text: 'Booked for Thursday at 2:00 PM.' }, endedAt: at(6, 5), link: { kind: 'report', agent: 'lead', turnId: 't-9', requestId: null }, ...o });
const failed = (o = {}) => proj({ state: 'failed', line: { label: 'Failed:', text: 'The bank asked for a code.' }, endedAt: at(2, 10), link: { kind: 'chat', agent: 'lead', turnId: null, requestId: null }, ...o });

function fixture() {
  return view([
    waiting({ id: 'w1' }), waiting({ id: 'w2', waitingSince: NOW - 3 * MIN, person: { name: 'Owner', words: 'x', at: at(6, 50), own: true } }),
    proj({ id: 'a1', helping: 3, work: [item(), item({ state: 'queued' }), item({ state: 'done', endedAt: at(6, 0) })] }),
    proj({ id: 'a2', eta: { at: at(7, 30), late: false } }),
    proj({ id: 'q1', state: 'queued', line: { label: 'Not started:', text: 'waits for “Fix the printer setup” to finish.' }, person: { name: 'Owner', words: 'y', at: at(5, 12), own: true } }),
    done({ id: 'd1' }), failed({ id: 'f1', endedAt: at(5, 0) }),
    done({ id: 'e1', endedAt: at(15, 41, 28) }),
  ], [item({ id: 'h1', kind: 'Background job', title: 'Full test run' })]);
}

test('sections and counts: the summary counts projects only and equals the headers; work and housekeeping are never counted', () => {
  const h = T.render(fixture());
  const t = text(h);
  const heads = ['Waiting for you (2)', 'Working now (2)', 'Queued (1)', 'Finished today (2)', 'Earlier (1)', 'Housekeeping (1)'];
  const idx = heads.map((w) => t.indexOf(w));
  assert.ok(idx.every((i) => i >= 0), 'every header drawn: ' + JSON.stringify(idx));
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'in the note\'s order');
  const sum = text(h.slice(h.indexOf('<nav class="tv-sum"'), h.indexOf('</nav>'))).trim();
  assert.equal(sum, '2 waiting for you 2 working 1 queued 2 finished today', 'the three items under a1 and the housekeeping item add nothing');
  for (const k of ['waiting', 'working', 'queued', 'today']) assert.match(h, new RegExp('<button[^>]*data-tv-jump="' + k + '"'));
  // open by default: Waiting, Working, Queued, Finished today; folded: Earlier, Housekeeping
  for (const [k, on] of [['waiting', true], ['working', true], ['queued', true], ['today', true], ['earlier', false], ['housekeeping', false]]) {
    assert.match(h, new RegExp('data-tv="sec:' + k + '" aria-expanded="' + on + '"'), k);
  }
  // Housekeeping only with items; Working now stays at zero with its sentence; no projects at all: the two sentences
  assert.doesNotMatch(T.render(view([proj()])), /data-sec="housekeeping"/);
  assert.match(text(T.render(view([done()]))), /Working now \(0\) Nothing is being worked on right now\./);
  const q = T.render(view([done()]));
  assert.equal(text(q.slice(q.indexOf('<nav'), q.indexOf('</nav>'))).trim(), 'nothing working 1 finished today');
  assert.match(text(T.render(view([]))), /Nothing is being worked on right now\. Ask your lead agent for something and it shows up here\./);
});

test('the project row: chip, lead, "+N helping", title, and a labelled line per state', () => {
  const h = T.render(fixture());
  const a1 = rowOf(h, 'a1');
  assert.match(a1, /<div class="tv-l1"><span class="tv-chip tv-c-work"><span aria-hidden="true">⏳<\/span> Working<\/span><span class="tv-who">/, 'the chip comes first');
  assert.match(a1, /<span class="tv-agent">Lead<\/span><\/span><span class="tv-plus tv-plus1">\+3 helping<\/span>/);
  assert.match(a1, /<div class="tv-title">Fix the printer setup<\/div>/);
  const label = (p) => /<div class="tv-l3[^"]*"><b>([^<]*)<\/b>/.exec(T.projectRow(p, { now: NOW, open: {}, shown: {} }))[1];
  assert.equal(label(proj()), 'Now:');
  assert.equal(label(waiting()), 'Needs your answer:');
  assert.equal(label(proj({ state: 'queued', line: { label: 'Not started:', text: 'x' } })), 'Not started:');
  assert.equal(label(proj({ state: 'queued', line: { label: 'Paused:', text: 'x' } })), 'Paused:');
  assert.equal(label(done()), 'Result:');
  assert.equal(label(failed()), 'Failed:');
  assert.equal(label(proj({ state: 'stopped', line: { label: 'Stopped:', text: 'by you.' } })), 'Stopped:');
  assert.equal(label(proj({ state: 'done', line: null })), 'Result:', 'a missing label: the state\'s own');
  // the decision on a waiting row is drawn in full: no clamp class, and the CSS lifts the clamp for it
  const w = T.projectRow(waiting(), { now: NOW, open: {}, shown: {} });
  assert.match(w, /<div class="tv-l3 tv-full"><b>Needs your answer:<\/b> The plan has 4 steps\. Approve step 0, a survey booking at \$180\? It is the cheapest of the three quotes and it can be booked for Thursday\.<\/div>/);
  assert.match(T.CSS, /\.tv-l3\.tv-full \{ display: block; overflow: visible; -webkit-line-clamp: unset; \}/);
  assert.match(T.CSS, /\.tv-row\.tv-s-waiting_you \{ border-color: var\(--tv-wait-fg\); \}/, 'a waiting row has an outline in the waiting colour');
  assert.match(T.CSS, /\.tv-s-waiting_you \.tv-l3 b \{ color: var\(--tv-wait-fg\); \}/, 'its label in the waiting colour');
});

test('a working project: an estimate, "⚠ Late: was expected …" or "no estimate yet"; "⚠ No update for N min" past 30 minutes', () => {
  const l4 = (o) => T.line4(proj(o), NOW).parts.map((p) => p.text);
  assert.deepEqual(l4({ eta: { at: at(7, 30), late: false } }), ['expected about 7:30 AM', 'updated 2 min ago']);
  assert.deepEqual(l4({ eta: null }), ['no estimate yet', 'updated 2 min ago']);
  assert.deepEqual(l4({ eta: { at: NOW - 5 * MIN, late: false } }), ['expected about 6:55 AM', 'updated 2 min ago'], 'exactly 5 min past: not yet late');
  assert.deepEqual(l4({ eta: { at: at(6, 10), late: true } }), ['⚠ Late: was expected 6:10 AM', 'updated 2 min ago']);
  assert.deepEqual(l4({ lineAt: NOW - 30 * MIN }), ['no estimate yet', 'updated 30 min ago'], 'exactly 30 min: not yet');
  assert.deepEqual(l4({ lineAt: NOW - 40 * MIN }), ['no estimate yet', '⚠ No update for 40 min']);
  assert.deepEqual(l4({ lineAt: NOW - 20000 }), ['no estimate yet', 'updated just now']);
  const parts = T.line4(proj({ lineAt: NOW - 40 * MIN, eta: { at: at(6, 10) } }), NOW).parts;
  assert.deepEqual(parts.map((p) => p.warn), [true, true], 'both warnings are marked');
  // drawn bold and unbreakable; every working row has one of the three
  const h = T.render(view([proj({ id: 'x', lineAt: NOW - 40 * MIN, eta: { at: at(6, 10) } })]));
  assert.match(h, /<span class="tv-p tv-warn">⚠ Late: was expected 6:10 AM<\/span><span class="tv-p tv-warn">⚠ No update for 40 min<\/span>/);
  assert.match(T.CSS, /\.tv-p \{ white-space: nowrap; \}/);
  for (const p of fixture().projects.filter((x) => x.state === 'working')) {
    assert.match(T.line4(p, NOW).parts[0].text, /^(expected about|⚠ Late: was expected|no estimate yet)/);
  }
  // in Working now, a project with a warning comes first
  const d = view([proj({ id: 'calm', person: { at: at(6, 59), own: true } }), proj({ id: 'quiet', lineAt: NOW - 45 * MIN, person: { at: at(3, 0), own: true } })]);
  assert.deepEqual(rowsIn(T.render(d)), ['quiet', 'calm']);
});

test('a waiting row says "asked N min ago" from waitingSince (never an older time), then the time after an hour', () => {
  const l4 = (o) => T.line4(waiting(o), NOW).parts.map((p) => p.text);
  assert.deepEqual(l4({ waitingSince: NOW - 12 * MIN, startedAt: at(1, 0), lineAt: at(2, 0) }), ['asked 12 min ago']);
  assert.deepEqual(l4({ waitingSince: NOW - 30000 }), ['asked just now']);
  assert.deepEqual(l4({ waitingSince: at(5, 30) }), ['asked 5:30 AM']);
  assert.match(text(T.render(view([waiting({ id: 'w' })]))), /asked 12 min ago Go to the question →/);
});

test('line 4 of queued and ended rows: asked / started, finished, failed, stopped (with the date on earlier days)', () => {
  const l4 = (p) => T.line4(p, NOW).parts.map((x) => x.text).join(' | ');
  assert.equal(l4(proj({ state: 'queued', line: { label: 'Not started:', text: 'x' }, person: { at: at(5, 12), own: true } })), 'asked 5:12 AM');
  assert.equal(l4(proj({ state: 'queued', line: { label: 'Not started:', text: 'x' }, person: null, startedAt: at(5, 46) })), 'asked 5:46 AM');
  assert.equal(l4(done()), 'finished 6:05 AM');
  assert.equal(l4(done({ endedAt: at(15, 41, 28) })), 'finished Nov 28, 3:41 PM');
  assert.equal(l4(failed()), 'failed 2:10 AM');
  assert.equal(l4(proj({ state: 'stopped', endedAt: at(2, 10) })), 'stopped 2:10 AM');
});

test('Finished today: the newest three without a press, then "Show N more"; a failed project is never folded away', () => {
  const list = [done({ id: 'd1', endedAt: at(6, 50) }), done({ id: 'd2', endedAt: at(6, 40) }), done({ id: 'd3', endedAt: at(6, 30) }),
    failed({ id: 'f1', endedAt: at(6, 20) }), done({ id: 'd4', endedAt: at(6, 10) })];
  const h = T.render(view(list));
  const sec = sectionOf(h, 'today');
  assert.deepEqual(rowsIn(sec), ['d1', 'd2', 'd3', 'f1'], 'three newest, plus the failed one');
  assert.match(text(sec), /Finished today \(5\) · 1 failed/);
  assert.match(sec, /<span class="tv-failn">1 failed<\/span>/);
  assert.match(sec, /data-tv-more="today">Show 1 more<\/button>/);
  assert.deepEqual(rowsIn(sectionOf(T.render(view(list), { shown: { today: true } }), 'today')), ['d1', 'd2', 'd3', 'f1', 'd4']);
  // the person folds the section: the failed one stays
  assert.deepEqual(rowsIn(sectionOf(T.render(view(list), { open: { 'sec:today': false } }), 'today')), ['f1']);
  // Earlier is folded, but its failed project is still shown
  const old = view([done({ id: 'o1', endedAt: at(9, 0, 27) }), failed({ id: 'o2', endedAt: at(8, 0, 27) })]);
  assert.match(T.render(old), /data-tv="sec:earlier" aria-expanded="false"/);
  assert.deepEqual(rowsIn(sectionOf(T.render(old), 'earlier')), ['o2']);
  assert.deepEqual(rowsIn(sectionOf(T.render(old, { open: { 'sec:earlier': true } }), 'earlier')), ['o1', 'o2']);
  // Earlier: 20 at a time
  const many = view(Array.from({ length: 45 }, (_, i) => done({ id: 'e' + i, endedAt: at(10, 0, 27) - i * MIN })));
  const first = T.render(many, { open: { 'sec:earlier': true } });
  assert.equal(rowsIn(first).length, 20);
  assert.match(first, /data-tv-more="earlier">Show 20 more<\/button>/);
});

test('the opened row: the full line unclamped, What this is, You asked, Who is on it, Started, Open the chat with the lead', () => {
  const p = proj({ id: 'o', person: { name: 'Owner', words: 'Please fix the printer', at: at(21, 14, 28), own: true }, startedAt: at(21, 16, 28) });
  const folded = T.render(view([p]));
  assert.doesNotMatch(folded, /tv-body|What this is/);
  assert.match(folded, /data-tv="o" aria-expanded="false"/);
  const h = T.render(view([p]), { open: { o: true } });
  assert.match(h, /class="tv-row tv-s-working tv-open" data-key="o"/);
  assert.match(T.CSS, /\.tv-open \.tv-title, \.tv-open \.tv-l3 \{ display: block; overflow: visible; -webkit-line-clamp: unset; \}/, 'the opened row shows the full line');
  const t = text(rowOf(h, 'o'));
  assert.match(t, /What this is The printer at home prints again\./);
  assert.match(t, /You asked Lead on Nov 28 at 9:14 PM Please fix the printer/);
  assert.match(h, /<q class="tv-words">Please fix the printer<\/q>/);
  assert.match(t, /Who is on it Lead \(lead\), Helper/);
  assert.match(t, /Started Nov 28, 9:16 PM/);
  assert.match(h, /<button type="button" class="tv-btn tv-link" data-tv-chat="lead">Open the chat with Lead<\/button>/);
  assert.doesNotMatch(h, /Stop…|tv-stop/, 'no Stop: there is no endpoint');
  // today: "You asked Lead at 4:58 AM"; another person's project: their name
  assert.match(text(T.render(view([proj({ id: 'p2' })]), { open: { p2: true } })), /You asked Lead at 4:58 AM/);
  assert.match(text(T.render(view([proj({ id: 'p3', person: { name: 'Sam', words: 'hi', at: at(4, 58), own: false } })]), { open: { p3: true } })), /Sam asked Lead at 4:58 AM/);
});

test('"Work behind this (N)" is folded with its counts; unfolded: working first, five shown, one item per resumed hand-off', () => {
  const work = [
    item({ id: 'k-done', state: 'done', title: 'Fix unreadable answers', line: 'both reviews accepted', endedAt: at(6, 50), resumed: 1 }),
    item({ id: 'k-work', title: 'Keep a draft', line: 'Writing the check', lineAt: NOW - 4 * MIN }),
    item({ id: 'k-q', state: 'queued', title: 'Find the scanner', line: null, agent: { name: 'helper2', display: 'Second helper', icon: null }, kind: 'Research' }),
    item({ id: 'k-old', state: 'done', title: 'Older', line: null, endedAt: at(5, 0), resumed: 3 }),
  ];
  const p = proj({ id: 'big', work });
  const h = T.render(view([p]), { open: { big: true } });
  assert.match(h, /<button type="button" class="tv-btn tv-wbh" data-tv="work:big" aria-expanded="false">/);
  assert.match(text(h), /Work behind this \(4\) 1 working · 1 queued · 2 done/);
  assert.doesNotMatch(h, /tv-kid"/, 'folded');
  assert.match(text(T.render(view([p]))), /Working now \(1\)/, 'items are not counted');
  const u = T.render(view([p]), { open: { big: true, 'work:big': true } });
  assert.deepEqual([...u.matchAll(/<li class="tv-kid" data-key="w:([^"]+)"/g)].map((m) => m[1]), ['k-work', 'k-q', 'k-done', 'k-old'], 'working, queued, then finished newest first');
  const t = text(u);
  assert.match(t, /Helper Task ⏳ Working Keep a draft Writing the check updated 4 min ago/);
  assert.match(t, /Second helper Research ◷ Queued Find the scanner/);
  assert.match(t, /Fix unreadable answers both reviews accepted picked up again after a break · finished 6:50 AM/);
  assert.match(t, /Older picked up again 3 times · finished 5:00 AM/);
  assert.equal((u.match(/data-key="w:k-done"/g) || []).length, 1, 'a resumed hand-off is one item');
  // more than five: "Show N more (all done)"
  const seven = proj({ id: 'seven', work: [item({ id: 's0' }), ...Array.from({ length: 6 }, (_, i) => item({ id: 's' + (i + 1), state: 'done', endedAt: at(6, i) }))] });
  const s = T.render(view([seven]), { open: { seven: true, 'work:seven': true } });
  assert.equal((s.match(/<li class="tv-kid"/g) || []).length, 5);
  assert.match(s, /data-tv-more="work:seven">Show 2 more \(all done\)<\/button>/);
  assert.equal((T.render(view([seven]), { open: { seven: true, 'work:seven': true }, shown: { 'work:seven': true } }).match(/<li class="tv-kid"/g) || []).length, 7);
});

test('Housekeeping: folded, one sentence, four items then "Show N more"; only when the list has items', () => {
  const hk = Array.from({ length: 6 }, (_, i) => item({ id: 'h' + i, kind: 'Background job', title: 'Full test run ' + i, line: null, agent: { name: 'lead', display: 'Lead', icon: '\u{1F3BC}' }, state: 'done', endedAt: at(6, 24) }));
  const folded = T.render(view([proj()], hk));
  assert.match(text(folded), /Housekeeping \(6\)/);
  assert.doesNotMatch(folded, /tv-it"/);
  const h = sectionOf(T.render(view([proj()], hk), { open: { 'sec:housekeeping': true } }), 'housekeeping');
  assert.match(text(h), /Upkeep your agents run by themselves\. Not part of anything you asked for\./);
  assert.equal((h.match(/<li class="tv-it"/g) || []).length, 4);
  assert.match(text(h), /Full test run 0 ✓ Done \u{1F3BC} Lead · Background job finished 6:24 AM/u);
  assert.match(h, /data-tv-more="hk">Show 2 more<\/button>/);
  assert.match(text(T.render(view([], hk))), /Nothing is being worked on right now\..*Housekeeping \(6\)/, 'housekeeping alone: the empty sentences, then the section');
});

test('links: Go to the question / Read the report / Open the chat carry the agent and the request or turn id', () => {
  const ctx = { now: NOW, open: {}, shown: {} };
  assert.match(T.projectRow(waiting(), ctx), /<button type="button" class="tv-btn tv-go" data-tv-chat="lead" data-tv-req="q-7">Go to the question →<\/button>/);
  assert.match(T.projectRow(done(), ctx), /<button type="button" class="tv-btn tv-go" data-tv-chat="lead" data-tv-req="t-9">Read the report →<\/button>/);
  assert.match(T.projectRow(failed(), ctx), /<button type="button" class="tv-btn tv-go" data-tv-chat="lead">Open the chat →<\/button>/);
  assert.doesNotMatch(T.projectRow(proj({ link: { kind: 'chat', agent: 'lead' } }), ctx), /tv-go/, 'a working row has no link');
  assert.doesNotMatch(T.projectRow(failed({ link: { kind: 'chat', agent: null } }), ctx), /tv-go/, 'an agent the viewer may not see: no link');
  // pressing them calls openChat(agent, requestId | turnId | null)
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, addEventListener() {}, removeEventListener() {} };
  global.fetch = async () => ({ ok: false });
  const realSet = global.setInterval; global.setInterval = () => 1;
  const calls = [];
  // a button parsed from the drawn HTML: its data-tv-* attributes, nothing else
  const press = (html, label) => {
    const m = new RegExp('<button([^>]*)>' + label + '</button>').exec(html);
    assert.ok(m, 'drawn: ' + label);
    const attrs = Object.fromEntries([...m[1].matchAll(/(data-tv[\w-]*)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    const btn = { hasAttribute: (k) => k in attrs, getAttribute: (k) => (k in attrs ? attrs[k] : null) };
    box.handlers.click({ target: { closest: () => btn } });
  };
  try {
    T.open(box, { openChat: (a, r) => calls.push([a, r]) });
    press(T.projectRow(waiting(), ctx), 'Go to the question →');
    press(T.projectRow(done(), ctx), 'Read the report →');
    press(T.projectRow(failed(), ctx), 'Open the chat →');
    press(T.render(view([proj({ id: 'oc' })]), { open: { oc: true } }), 'Open the chat with Lead');
    assert.deepEqual(calls, [['lead', 'q-7'], ['lead', 't-9'], ['lead', null], ['lead', null]]);
  } finally { T.close(); global.setInterval = realSet; delete global.document; delete global.fetch; }
});

// ── the browser part ──
function harness(answers, opts) {
  const box = { isConnected: true, classes: [], classList: { add(c) { box.classes.push(c); } }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {},
    contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  let i = 0;
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  global.fetch = async (url, o) => {
    (harness.calls = harness.calls || []).push([url, o]);
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Promise) return a;
    return a ? { ok: true, json: async () => a } : { ok: false };
  };
  const realSet = global.setInterval, realTo = global.setTimeout, realClear = global.clearTimeout;
  global.setInterval = () => 1;
  const timers = [];
  global.setTimeout = (fn, ms) => { if (ms === 5000) { timers.push(fn); return 99; } return realTo(fn, ms); };
  global.clearTimeout = (h) => { if (h !== 99) realClear(h); };
  const done = () => { T.close(); global.setInterval = realSet; global.setTimeout = realTo; global.clearTimeout = realClear; delete global.document; delete global.fetch; };
  T.open(box, opts || {});
  return { box, done, timers };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const refreshBtn = { hasAttribute: (k) => k === 'data-tv-refresh', getAttribute: () => null };

test('Refresh: "Refreshing…" at once (aria-busy, aria-disabled), then "Updated just now" for 5 s; a failure says so and keeps the list', async () => {
  let release;
  const slow = new Promise((r) => { release = r; });
  harness.calls = [];
  const { box, done, timers } = harness([view([proj({ id: 'r1', title: 'First list' })]), slow, null]);
  try {
    await tick();
    assert.match(box.innerHTML, /First list/);
    assert.match(box.innerHTML, /Updated 7:00 AM/);
    box.handlers.click({ target: { closest: () => refreshBtn } });
    assert.match(box.innerHTML, /<button type="button" class="tv-btn tv-refresh" data-tv-refresh aria-label="Refresh" aria-busy="true" aria-disabled="true"><span aria-hidden="true">↻<\/span> Refreshing…<\/button>/);
    assert.match(box.innerHTML, /<span class="tv-updated" role="status">Refreshing…<\/span>/);
    release({ ok: true, json: async () => view([proj({ id: 'r1', title: 'Second list' })]) });
    await tick();
    assert.match(box.innerHTML, /Second list/);
    assert.match(box.innerHTML, /Updated just now/);
    assert.doesNotMatch(box.innerHTML, /aria-busy/);
    assert.equal(timers.length, 1, 'one 5 s timer');
    timers[0]();
    assert.match(box.innerHTML, /Updated 7:00 AM/, 'after 5 s the time again');
    box.handlers.click({ target: { closest: () => refreshBtn } });
    await tick();
    assert.match(box.innerHTML, /Could not refresh\. Showing the last list\./);
    assert.match(box.innerHTML, /Second list/, 'the last list stays');
    assert.ok(harness.calls.every(([u, o]) => u === '/api/tasks' && o.cache === 'no-store'), 'every fetch skips the cache');
  } finally { done(); }
});

test('rows hold their section while open or under the pointer, and move only once both are gone', async () => {
  const before = view([proj({ id: 'm', title: 'Moving project' }), proj({ id: 'n' })]);
  const after = view([done({ id: 'm', title: 'Moving project', endedAt: NOW - MIN }), proj({ id: 'n' })]);
  const { box, done: end } = harness([before, after, after, after]);
  const secOfRow = (html, id) => { const i = html.indexOf('data-key="' + id + '"'); const s = html.lastIndexOf('data-sec="', i); return /data-sec="(\w+)"/.exec(html.slice(s))[1]; };
  try {
    await tick();
    assert.equal(secOfRow(box.innerHTML, 'm'), 'working');
    T._state.open.m = true;                      // the person opened it
    await T.refresh();
    assert.equal(secOfRow(box.innerHTML, 'm'), 'working', 'open: it stays in Working now');
    assert.match(box.innerHTML, /class="tv-row tv-s-done tv-open" data-key="m"/, 'with its new chip and line');
    assert.match(text(sectionOf(box.innerHTML, 'working')), /Working now \(2\)/);
    T._state.open.m = false; T._state.pointer = true;   // closed, but the pointer is over the list
    await T.refresh();
    assert.equal(secOfRow(box.innerHTML, 'm'), 'working', 'under the pointer: it stays');
    T._state.pointer = false;                    // both gone
    await T.refresh();
    assert.equal(secOfRow(box.innerHTML, 'm'), 'today', 'now it moves to Finished today');
    assert.equal(text(box.innerHTML.slice(box.innerHTML.indexOf('<nav'), box.innerHTML.indexOf('</nav>'))).trim(), '1 working 1 finished today');
  } finally { end(); }
  // the pure form: place keeps the section, hold keeps the order
  const d = view([done({ id: 'x', endedAt: NOW - MIN }), proj({ id: 'y', person: { at: at(6, 0), own: true } })]);
  assert.deepEqual(T.layout(d, { place: { x: 'working' } }).working.map((p) => p.id), ['y', 'x']);
  assert.deepEqual(T.layout(d, { place: { x: 'working' }, hold: { working: ['x', 'y'] } }).working.map((p) => p.id), ['x', 'y']);
});

test('the phone class draws the same rows and words as the desktop', async () => {
  const a = harness([fixture()], { heading: false });
  await tick();
  const desk = a.box.innerHTML;
  a.done();
  const b = harness([fixture()], { heading: false, phone: true });
  await tick();
  const phone = b.box.innerHTML;
  const classes = b.box.classes.slice();
  b.done();
  assert.match(desk, /Fix the printer setup/);
  assert.equal(phone, desk);
  assert.deepEqual(classes, ['tv', 'tv-phone']);
  assert.match(T.CSS, /\.tv\.tv-phone \{ --tv-title: 17px; --tv-chip: 12\.5px; --tv-name: 14px; --tv-line: 15px; --tv-meta: 13px; --tv-px: 14px; --tv-py: 13px;/, 'the note\'s phone sizes');
  assert.match(T.CSS, /--tv-title: 15px; --tv-chip: 11\.5px; --tv-name: 13px; --tv-line: 13\.5px; --tv-meta: 12px; --tv-px: 12px; --tv-py: 11px;/, 'and desktop');
});

test('one WORDS table and the small functions the brief names; no variation selector, escaped input, never throws', () => {
  for (const k of ['projectRow', 'details', 'workList', 'workItem', 'housekeeping', 'section']) assert.equal(typeof T[k], 'function', k);
  assert.equal(typeof T.WORDS, 'object');
  assert.equal(T.WORDS.links.question, 'Go to the question →');
  assert.ok(SRC.indexOf('const WORDS = {') < SRC.indexOf('function fmtTime'), 'WORDS sits at the top');
  assert.ok(!SRC.includes(String.fromCharCode(0xfe0f)) && !SRC.includes(String.fromCharCode(0x200d)), 'no variation selector or joiner in the file');
  const h = T.render(view([proj({ id: '<id>', title: '<script>x</script>', lead: { name: '"><x', display: '<i>L</i>', icon: '<b>' }, line: { label: '<u>', text: '<img>' },
    person: { name: '<s>', words: '<img src=x>', at: NOW, own: false }, work: [item({ title: '<t>', agent: { display: '<a>' } })] })], [item({ title: '<h>' })]),
    { open: { '<id>': true, 'work:<id>': true, 'sec:housekeeping': true } });
  assert.doesNotMatch(h, /<script>|<i>L|<u>|<img|"><x|<s>|<t>|<a>|<h>|<id>/);
  assert.match(h, /&lt;b&gt;/, 'the icon is escaped too (the row\'s own <b> is the label)');
  assert.doesNotThrow(() => T.render({ ok: true, v: 3, projects: [{}, null, 7, { state: 'failed', link: {} }, { work: [null, {}], helping: 'x', eta: {}, person: {} }], housekeeping: [{}, null] },
    { open: { 'sec:housekeeping': true, undefined: true } }));
  assert.match(text(T.render({ ok: true, v: 3, now: NOW, projects: [{ id: 'q' }] })), /Another agent/, 'no lead: a neutral word');
  assert.doesNotMatch(text(T.render(fixture(), { open: { a1: true, 'work:a1': true, 'sec:housekeeping': true, 'sec:earlier': true } })), /\bhub\b/i);
});

test('opened: "What this is" and the sentence come first, before "You asked"; with no sentence there is no such block', () => {
  const d = T.details(proj({ id: 'w1' }), { now: NOW, open: {}, shown: {} });
  const i = d.indexOf('What this is');
  assert.ok(i >= 0 && i < d.indexOf('You asked'), 'What this is comes first');
  assert.match(d, /^<div class="tv-body" id="tv-b-w1"><div class="tv-k">What this is<\/div><div class="tv-v">The printer at home prints again\.<\/div>/);
  const none = T.details(proj({ id: 'w2', what: null }), { now: NOW, open: {}, shown: {} });
  assert.ok(!none.includes('What this is'));
  assert.ok(!T.details(proj({ id: 'w3', what: '  ' }), { now: NOW, open: {}, shown: {} }).includes('What this is'));
});

test('a queued row\'s line 4 says asked, never started', () => {
  const q = T.projectRow(proj({ id: 'q1', state: 'queued', line: { label: 'Not started:', text: 'waits for Studio to be free.' }, person: { at: at(5, 12), own: true }, startedAt: at(5, 30) }), { now: NOW, open: {}, shown: {} });
  assert.match(text(q), /asked 5:12 AM/);
  assert.doesNotMatch(text(q), /started 5:/);
});

test('narrow panel: "+N helping" is drawn on line 1 and at the start of line 4, and CSS shows one; line 4 wraps with its link on the right', () => {
  const row = T.projectRow(proj({ id: 'h1', helping: 3 }), { now: NOW, open: {}, shown: {} });
  assert.equal((row.match(/\+3 helping/g) || []).length, 2);
  assert.match(row, /<div class="tv-l1">.*<span class="tv-plus tv-plus1">\+3 helping<\/span>/);
  assert.match(row, /<span class="tv-meta"><span class="tv-p tv-plus tv-plus4">\+3 helping<\/span>/);
  assert.ok(!T.projectRow(proj({ id: 'h2', helping: 0 }), { now: NOW, open: {}, shown: {} }).includes('helping'));
  assert.match(SRC, /\.tv-view \{ container: tv \/ inline-size; \}/);
  assert.match(SRC, /@container tv \(max-width: 359\.98px\) \{ \.tv-plus1 \{ display: none; \} \.tv-plus4 \{ display: inline; \} \}/);
  assert.match(SRC, /\.tv-plus4 \{ display: none; \}/);
  assert.match(SRC, /\.tv-l4 \{ display: flex; flex-wrap: wrap;/);
  assert.match(SRC, /\.tv-go \{[^}]*margin: -6px 0 -6px auto;/);
  assert.match(SRC, /\.tv-meta \{ flex: 1 1 auto;/);
});
