'use strict';
// 'Maestro turn' cards in the main chat view (design review 2026-11-28, phone and desktop). The card in the screenshots was a Build Team
// turn ("Follow TEAM-PLAYBOOK.md in your workspace. Propose a team for Maestro…", origin kind 'build_team'): the proof's click on the agent
// row / sidebar button landed on the row's "Build team" link. A turn the person pressed (Build Team, Set up teams, Optimize team) is meant
// to show in the main view, open; but autoInfoOf had no label for those kinds and fell through to the generic 'Maestro turn' (card and
// "from Maestro turn" line), so it read as a hub-started turn leaking into the main view. Now those kinds carry their own label.
// The main view rules themselves are held here too: a live hub-started turn adds nothing visible in 'main', its card shows in 'all',
// a turn marked for the owner shows in 'main'; after a reload the hub's main page leaves the turn out (a summary line only).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const A = require('../lib/ui-auto-turns');
const V = require('../lib/ui-chat-view');
const H = require('../lib/chat-history');

const ROOT = path.join(__dirname, '..');
const mjs = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const BEGIN = '// ── auto-turn helpers (begin) ──', END = '// ── auto-turn helpers (end) ──';
const block = (src) => { const a = src.indexOf(BEGIN), b = src.indexOf(END); assert.ok(a >= 0 && b > a); return src.slice(a, b + END.length); };
const helpersOf = (src) => new Function(`${block(src)}\nreturn { autoInfoOf, autoGroupHistory };`)();
const COPIES = { lib: A, phone: helpersOf(mjs), desktop: helpersOf(app) };

const u = (content, extra = {}) => ({ role: 'user', content, ts: '2026-11-28T22:36:00Z', ...extra });
const r = (content, extra = {}) => ({ role: 'assistant', content, ts: '2026-11-28T22:36:01Z', ...extra });
const BUILD = { kind: 'build_team', for: 'maestro', label: 'Building a team for Maestro' };
const PROMPT = 'Follow TEAM-PLAYBOOK.md in your workspace. Propose a team for Maestro, or say none is needed, and submit it with team_plan.';

test('the person-pressed team turns have their own label in every copy (was the generic "Maestro turn")', () => {
  for (const [name, X] of Object.entries(COPIES)) {
    assert.strictEqual(X.autoInfoOf(u(PROMPT, { origin: BUILD })).label, 'Building a team for Maestro', name);
    assert.strictEqual(X.autoInfoOf(u(PROMPT, { origin: { kind: 'build_team' } })).label, 'Building a team', `${name}: an archive row keeps only the kind`);
    assert.strictEqual(X.autoInfoOf(u('Follow TEAM-PLAYBOOK.md (Set up teams).', { origin: { kind: 'team_setup', label: 'Setting up teams' } })).label, 'Setting up teams', name);
    assert.strictEqual(X.autoInfoOf(u('x', { origin: { kind: 'team_setup' } })).label, 'Setting up teams', name);
    assert.strictEqual(X.autoInfoOf(u('x', { origin: { kind: 'optimize_team', for: 'atlas', label: 'Reviewing the team of Atlas' } })).label, 'Reviewing the team of Atlas', name);
    assert.strictEqual(X.autoInfoOf(u('x', { origin: { kind: 'optimize_team' } })).label, 'Reviewing a team', name);
    assert.strictEqual(X.autoInfoOf(u('x', { origin: { kind: 'mystery' } })).label, 'Maestro turn', `${name}: an unknown hub kind keeps the generic label`);
  }
});

test('the helper copies stay byte-identical (app.js indented, mobile.js and lib as is)', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'ui-auto-turns.js'), 'utf8');
  const strip = (s) => s.split('\n').map((l) => l.replace(/^ {4}/, '')).join('\n');
  assert.strictEqual(block(mjs), block(lib));
  assert.strictEqual(strip(block(app)), block(lib));
});

test('history: a Build Team turn shows open in the main view under its own label, never "Maestro turn"', () => {
  const hist = [u(PROMPT, { origin: BUILD }), r('OK.')];
  const keep = H.filterMainView(hist);
  assert.deepStrictEqual(keep, [true, true], 'the person pressed it: it stays in the main view');
  for (const [name, X] of Object.entries(COPIES)) {
    const items = X.autoGroupHistory(hist);
    assert.strictEqual(items.length, 1, name);
    assert.strictEqual(items[0].type, 'card');
    assert.strictEqual(items[0].label, 'Building a team for Maestro', `${name}: the card and its "from …" line`);
    assert.deepStrictEqual(items[0].open, [1], `${name}: the reply shows open under the card`);
  }
});

test('history: the main page leaves an unmarked hub-started turn out (one summary line), keeps a for_owner one; the all page keeps both', () => {
  const log = [
    u('[Consultation from agent "anvil"] Question?', { origin: { kind: 'consultation', from: 'anvil' }, ts: '2026-11-28T22:30:00Z' }),
    r('Answer.', { ts: '2026-11-28T22:30:05Z' }),
    u('hello', { ts: '2026-11-28T22:31:00Z' }),
    r('hi', { ts: '2026-11-28T22:31:02Z' }),
    u('[Job finished] Job "nightly" done', { origin: { kind: 'job_notice', jobName: 'nightly' }, ts: '2026-11-28T22:32:00Z' }),
    r('Marked.', { ts: '2026-11-28T22:32:05Z', for_owner: true }),
  ];
  const main = H.historyPage({ logEntries: log, archive: {}, view: 'main' }).history;
  assert.strictEqual(main[0].role, 'hidden_run', 'the consultation is one quiet line');
  assert.ok(!main.some((e) => e.content === 'Answer.'), 'its reply is not in the main page');
  assert.ok(main.some((e) => e.content === 'Marked.'), 'the reply marked for the owner is');
  const all = H.historyPage({ logEntries: log, archive: {}, view: 'all' }).history;
  assert.ok(all.some((e) => e.content === 'Answer.') && all.some((e) => e.content === 'Marked.'));
  assert.ok(!all.some((e) => e.role === 'hidden_run'));
  const cards = A.autoGroupHistory(all).filter((it) => it.type === 'card');
  assert.deepStrictEqual(cards.map((c) => c.label), ['Consultation from anvil', 'Job finished: nightly'], 'the all view folds them into cards');
});

// ── the phone's live path: onTurnStart cut out of mobile.js, run with the real helpers and a small DOM ──
const cut = (from, to) => { const a = mjs.indexOf(from); assert.ok(a >= 0, from); const b = mjs.indexOf(to, a + from.length); assert.ok(b > a, to); return mjs.slice(a, b); };
function mkBox() {
  return { children: [], appendChild(e) { const i = this.children.indexOf(e); if (i >= 0) this.children.splice(i, 1); this.children.push(e); e.parentNode = this; }, get lastElementChild() { return this.children[this.children.length - 1] || null; }, get firstElementChild() { return this.children[0] || null; } };
}
function mkEl(box) {
  const cl = new Set();
  const el = { parentNode: null, classList: { add: (c) => cl.add(c), remove: (c) => cl.delete(c), contains: (c) => cl.has(c) }, textContent: '', remove() {},
    get nextElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) + 1] || null : null; } };
  if (box) box.appendChild(el);
  return el;
}
const visible = (box) => box.children.filter((e) => !e.classList.contains('chat-view-hidden'));
function phoneLive({ view = 'main', forOwnerPending = {} } = {}) {
  const box = mkBox(), hubTurns = {}, labels = [];
  let target = box;   // where a bubble lands: the chat, or a card's body inside withRenderTarget
  const makeFoldHeader = (cls, label) => { labels.push(label); return { wrap: mkEl(), body: mkBox(), line: { textContent: '' } }; };
  const into = (el, fn) => { const prev = target; target = el; try { return fn(); } finally { target = prev; } };
  const f = new Function('activeTurnStart', 'openTurns', 'hubTurns', 'setLive', 'noteTurnOrigin', 'ownTurnFor', 'chatOpenFor', 'streams', 'chatHistory', 'samePrompt', 'foldAutoOn',
    'autoKindOfOrigin', 'autoInfoOf', 'reattaches', 'promptRecent', 'cardIsLast', 'makeFoldHeader', 'chatEl', 'timeLabel', 'addNote', 'addUserBubble', 'setBubbleTime', 'msgTimeLabel',
    'addAssistantBubble', 'withRenderTarget', 'originLabel', 'forOwnerPending', 'moveReplyOut', 'catchUpOpenAgent', 'scrollChat', 'paintStatus', 'viewNow', 'chatViewIsHubOrigin',
    'autoCardKind', 'reasoningEnd', 'paintChatStatus', 'busyCardEl', 'savedImageUrls', 'runLive',
    `let lastHistoryCard = null; ${cut('function unhideHubTurn(', 'function onTurnStart(ev) {')}; ${cut('function onTurnStart(ev) {', 'function onTurnDelta(ev) {')}; return { onTurnStart, unhideHubTurn };`)(
    () => {}, {}, hubTurns, () => {}, () => {}, () => false, () => true, new Map(), [], () => false, () => true,
    A.autoKindOfOrigin, A.autoInfoOf, new Map(), () => true, () => false, makeFoldHeader, () => box, () => 't', () => mkEl(target), () => mkEl(target), () => {}, () => 't',
    () => { const el = mkEl(target); return { el, body: mkEl() }; }, into, () => 'x', forOwnerPending,
    (t) => { api.unhideHubTurn(t); }, () => {}, () => {}, () => {}, () => view, V.chatViewIsHubOrigin, A.autoCardKind, () => {}, () => {}, null, () => [], () => {});
  const api = f;
  return { f, box, hubTurns, labels };
}
const CONSULT = { turnId: 'T1', agent: 'maestro', origin: { kind: 'consultation', from: 'anvil' }, message: '[Consultation from agent "anvil"] Question?', startedAt: '2026-11-28T22:40:00Z' };

test('phone live, main view: a hub-started turn adds nothing visible to the chat', () => {
  const m = phoneLive();
  m.f.onTurnStart(CONSULT);
  assert.ok(m.hubTurns.T1, 'still followed (its reply can be marked for the owner)');
  assert.deepStrictEqual(visible(m.box), [], 'nothing on screen');
});

test('phone live, all view: the same turn adds its folded card', () => {
  const a = phoneLive({ view: 'all' });
  a.f.onTurnStart(CONSULT);
  assert.strictEqual(visible(a.box).length, 1);
  assert.deepStrictEqual(a.labels, ['Consultation from anvil']);
});

test('phone live, main view: a turn marked for the owner shows', () => {
  const p = phoneLive({ forOwnerPending: { T1: { reason: 'r', at: 1 } } });
  p.f.onTurnStart(CONSULT);
  assert.strictEqual(visible(p.box).length, 1, 'the card (its reply moves out under it)');
  const late = phoneLive();
  late.f.onTurnStart(CONSULT);
  late.f.unhideHubTurn(late.hubTurns.T1);   // onForOwner -> moveReplyOut
  assert.strictEqual(visible(late.box).length, 1);
});

test('phone live, main view: a Build Team turn shows under its own label, not "Maestro turn"', () => {
  const b = phoneLive();
  b.f.onTurnStart({ turnId: 'B1', agent: 'maestro', origin: BUILD, message: PROMPT, startedAt: '2026-11-28T22:36:00Z' });
  assert.strictEqual(visible(b.box).length, 1, 'the person pressed it: in view');
  assert.deepStrictEqual(b.labels, ['Building a team for Maestro']);
});

test('desktop live: a hub-started turn is hidden in the main view (person-pressed team turns excepted), as on the phone', () => {
  const i = app.indexOf('const hubMain = chatViewGet(localStorage) === \'main\' && chatViewIsHubOrigin(ev.origin)');
  assert.ok(i > 0);
  const line = app.slice(i, app.indexOf('\n', i));
  assert.match(line, /ev\.origin\.kind !== 'build_team' && ev\.origin\.kind !== 'team_setup' && ev\.origin\.kind !== 'optimize_team'/);
});
