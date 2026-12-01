'use strict';
// Simple mode, a program's origin-less turn announced live (the hub's turn_start / turn snapshot carry `by`):
// an API-token or hub-service turn with no origin is announced as origin 'user'; with by: 'program' both pages fold it like a hub turn
// (no prompt bubble, its reply out of sight until marked for the owner), as a reload shows it. A by: 'person' turn from another device
// keeps its bubble; Advanced is unchanged. Functions are cut out of mobile.js / app.js and run with stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const V = require('../lib/ui-chat-view');
const A = require('../lib/ui-auto-turns');

const mobile = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const cutFrom = (js, from, to) => { const a = js.indexOf(from); assert.ok(a >= 0, from); const b = js.indexOf(to, a + from.length); assert.ok(b > a, to); return js.slice(a, b); };
function extractApp(name) {
  let at = app.indexOf(`async function ${name}(`);
  if (at < 0) at = app.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} present`);
  let p = app.indexOf('(', at); let pd = 0;
  for (; p < app.length; p++) { if (app[p] === '(') pd++; else if (app[p] === ')' && --pd === 0) break; }
  let i = app.indexOf('{', p); let depth = 0;
  for (; i < app.length; i++) { if (app[i] === '{') depth++; else if (app[i] === '}' && --depth === 0) break; }
  return app.slice(at, i + 1);
}

// ── a small DOM ──
function mkBox() {
  return { children: [], appendChild(e) { const i = this.children.indexOf(e); if (i >= 0) this.children.splice(i, 1); this.children.push(e); e.parentNode = this; },
    get lastElementChild() { return this.children[this.children.length - 1] || null; }, get firstElementChild() { return this.children[0] || null; } };
}
function mkEl() {
  const cl = new Set();
  return { parentNode: null, attrs: {}, classList: { add: (c) => cl.add(c), remove: (c) => cl.delete(c), contains: (c) => cl.has(c) }, className: '', textContent: '', setAttribute(k, v) { this.attrs[k] = v; },
    remove() { if (this.parentNode) { const c = this.parentNode.children; c.splice(c.indexOf(this), 1); this.parentNode = null; } },
    get nextElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) + 1] || null : null; } };
}

// ── phone: onTurnStart ──
function phoneStart({ simple, view = 'main', fold = false }) {
  const src = cutFrom(mobile, 'function onTurnStart(ev) {', 'function onTurnDelta(ev) {');
  const unhide = cutFrom(mobile, 'function unhideHubTurn(', 'function onTurnStart(ev) {');
  const box = mkBox();
  const el = () => { const e = mkEl(); box.appendChild(e); return e; };
  const hubTurns = {}, userBubbles = [], runLives = [], notes = [], noted = [];
  const mkCard = () => ({ wrap: el(), body: mkEl(), line: { textContent: '' } });
  const forOwnerPending = {};
  const f = new Function('activeTurnStart', 'openTurns', 'hubTurns', 'setLive', 'noteTurnOrigin', 'ownTurnFor', 'chatOpenFor', 'streams', 'chatHistory', 'samePrompt', 'foldAutoOn',
    'autoKindOfOrigin', 'autoInfoOf', 'reattaches', 'promptRecent', 'cardIsLast', 'makeFoldHeader', 'chatEl', 'timeLabel', 'addNote', 'addUserBubble', 'setBubbleTime', 'msgTimeLabel',
    'addAssistantBubble', 'withRenderTarget', 'originLabel', 'forOwnerPending', 'moveReplyOut', 'catchUpOpenAgent', 'scrollChat', 'paintStatus', 'viewNow', 'chatViewIsHubOrigin',
    'autoCardKind', 'reasoningEnd', 'paintChatStatus', 'busyCardEl', 'savedImageUrls', 'runLive', 'simpleOn',
    `let lastHistoryCard = null; ${unhide}; ${src}; return { onTurnStart, unhideHubTurn };`)(
    () => {}, {}, hubTurns, () => {}, (...a) => noted.push(a), () => false, () => true, new Map(), [], () => false, () => fold,
    A.autoKindOfOrigin, () => ({ kind: 'hand_off', label: 'Task', firstLine: 'x' }), new Map(), () => true, () => false,
    () => mkCard(), () => box, () => 't', (t) => { notes.push(t); return el(); }, (text) => { userBubbles.push(text); return el(); }, () => {}, () => 't', () => { const e = el(); return { el: e, body: mkEl() }; },
    (e, fn) => fn(), () => 'Hand-off', forOwnerPending, () => {}, () => {}, () => {}, () => {}, () => view, V.chatViewIsHubOrigin,
    () => 'hand_off', () => {}, () => {}, null, () => [], (ev) => { runLives.push(ev.turnId); }, () => simple);
  return { f, box, hubTurns, userBubbles, runLives, notes, noted, forOwnerPending };
}
const LIVE = { turnId: 'P1', agent: 'forge', origin: { kind: 'user' }, message: 'Summarize today\'s sales', startedAt: '2026-11-29T12:00:00Z' };

test('phone onTurnStart: Simple folds an origin-less program turn (by: program): no prompt bubble, no note, reply hidden, counted in the run line', () => {
  const s = phoneStart({ simple: true });
  s.f.onTurnStart({ ...LIVE, by: 'program' });
  assert.deepStrictEqual(s.userBubbles, [], 'the program\'s prompt is never the person\'s bubble');
  assert.deepStrictEqual(s.notes, [], 'no "sent from another device"');
  assert.deepStrictEqual(s.runLives, ['P1'], 'the quiet run line counts it');
  const t = s.hubTurns.P1;
  assert.ok(t && t.hiddenEls && t.hiddenEls.length >= 1 && t.hiddenEls.every(e => e.classList.contains('chat-view-hidden')), 'the reply is followed out of sight');
});

test('phone onTurnStart: a for_owner mark that came first shows the program turn\'s reply (as for a hub turn)', () => {
  const s = phoneStart({ simple: true });
  s.forOwnerPending.P1 = { reason: '', at: Date.now() };
  s.f.onTurnStart({ ...LIVE, by: 'program' });
  assert.ok(s.hubTurns.P1.hiddenEls.every(e => !e.classList.contains('chat-view-hidden')), 'the reply is shown');
  assert.deepStrictEqual(s.userBubbles, [], 'its prompt is still never the person\'s bubble');
  assert.ok(!(s.forOwnerPending.P1), 'the mark is used');
});

test('phone onTurnStart: a by: person turn from another device keeps its bubble and note; Advanced and a missing by are unchanged', () => {
  const p = phoneStart({ simple: true });
  p.f.onTurnStart({ ...LIVE, by: 'person', message: 'hello from the laptop' });
  assert.deepStrictEqual(p.userBubbles, ['hello from the laptop']);
  assert.strictEqual(p.notes.length, 1);
  assert.deepStrictEqual(p.runLives, []);
  assert.strictEqual(p.hubTurns.P1.hiddenEls, null, 'nothing hidden');
  for (const by of ['program', undefined]) {
    const a = phoneStart({ simple: false });
    a.f.onTurnStart({ ...LIVE, ...(by ? { by } : {}), message: 'from a token' });
    assert.deepStrictEqual(a.userBubbles, ['from a token'], `Advanced draws it (${by})`);
    assert.strictEqual(a.hubTurns.P1.hiddenEls, null);
    assert.deepStrictEqual(a.runLives, []);
  }
  const old = phoneStart({ simple: true });
  old.f.onTurnStart({ ...LIVE, message: 'an older hub: no by' });
  assert.deepStrictEqual(old.userBubbles, ['an older hub: no by'], 'no by: today\'s behaviour');
  // a restart delivery is never folded by the program rule
  const held = phoneStart({ simple: true });
  held.f.onTurnStart({ ...LIVE, by: 'program', origin: { kind: 'user', answersPerson: true } });
  assert.deepStrictEqual(held.runLives, []);
});

test('phone: noteTurnOrigin keeps prog for a program turn; onTurnEnd treats it as hub-started in Simple (not the person\'s own)', () => {
  const src = cutFrom(mobile, 'const turnOrigins = {};', '// What the busy card says for this agent');
  const t = new Function('chatViewIsHubOrigin', 'chatViewAnswersPerson', `${src}; return { turnOrigins, noteTurnOrigin };`)(V.chatViewIsHubOrigin, V.chatViewAnswersPerson);
  t.noteTurnOrigin('forge', 'P1', { kind: 'user' }, LIVE.startedAt, 'program');
  assert.strictEqual(t.turnOrigins.forge.prog, true);
  assert.strictEqual(t.turnOrigins.forge.hub, false, 'the busy card is not drawn for it');
  t.noteTurnOrigin('forge', 'P2', { kind: 'user' }, LIVE.startedAt, 'person');
  assert.strictEqual(t.turnOrigins.forge.prog, false);
  t.noteTurnOrigin('forge', 'P3', { kind: 'user' }, LIVE.startedAt);
  assert.strictEqual(t.turnOrigins.forge.prog, false);
  t.noteTurnOrigin('forge', 'P4', { kind: 'task' }, LIVE.startedAt, 'program');
  assert.strictEqual(t.turnOrigins.forge.prog, false, 'only an origin-less user turn');
  const end = cutFrom(mobile, 'function onTurnEnd(ev) {', 'function plain(s) {');
  assert.match(end, /const progEnd = typeof simpleOn === 'function' && simpleOn\(\) && !!\(to && to\.prog /);
  assert.match(end, /const ownTurn = ev\.origin\?\.kind === 'user' && !progEnd;/);
  assert.match(end, /\|\| progEnd;/);
  // every place that records the turn's origin passes the hub's by
  assert.match(mobile, /noteTurnOrigin\(ev\.agent, ev\.turnId, ev\.origin, ev\.startedAt, ev\.by\)/);
  assert.match(mobile, /noteTurnOrigin\(agent, d\.turn\.turnId, d\.turn\.origin, d\.turn\.startedAt, d\.turn\.by\)/);
  assert.match(mobile, /noteTurnOrigin\(agent, t\.turnId, t\.origin, t\.startedAt, t\.by\)/);
});

// ── phone: catchUpReattach / onForOwner (reconnect, wake, opened mid-turn) ──
function phoneReattach({ simple = true, turn, forOwnerPending = {}, ownerMarked = new Set() }) {
  const src = cutFrom(mobile, 'async function catchUpReattach(ra) {', '// Live status line under a re-attached bubble');
  const drawn = [], calls = [];
  const bubbleEl = mkEl();
  bubbleEl.before = () => {};
  const ra = { agent: 'forge', text: '', msgShown: false, bubble: { el: bubbleEl } };
  const reattaches = new Map([['forge', ra]]);
  const cur = { turn };   // the snapshot the next catch-up fetches (a test may change it between runs)
  const f = new Function('reattaches', 'fetchTurn', 'turnMatches', 'applyTurnNotify', 'bubbleLive', 'chatHistory', 'addNote', 'addUserBubble', 'savedImageUrls', 'setBubbleTime', 'msgTimeLabel', 'timeLabel', 'originLabel',
    'applyTurnFeed', 'reasoningSet', 'applyTurnProgress', 'chatOpenFor', 'showQuestion', 'pendingQuestionsByAgent', 'finishReattach', 'paintReattach', 'reattachLine', 'simpleOn', 'viewNow', 'chatViewAnswersPerson', 'simpleAutoProvenance', 'forOwnerPending', 'ownerMarked',
    `${src}; return catchUpReattach;`)(
    reattaches, async () => ({ turn: cur.turn }), () => true, () => {}, () => true, [], (t) => { drawn.push(['note', t]); return { t }; }, (t, i, auto) => { drawn.push(['user', t, auto]); return { t }; }, () => [], () => {}, () => 't', () => 't', () => 'Task',
    () => calls.push('feed'), () => {}, () => calls.push('progress'), () => false, () => {}, new Map(), (r, text) => calls.push(['finish', text]), () => calls.push('paint'), () => 'line', () => simple, () => 'main', V.chatViewAnswersPerson,
    (o) => V.chatViewIsHubOrigin(o), forOwnerPending, ownerMarked);
  return { run: () => f(ra), drawn, calls, ra, bubbleEl, reattaches, cur, ownerMarked };
}
const SNAP = { turnId: 'P1', startedAt: '2026-11-29T12:00:00Z', origin: { kind: 'user' }, message: 'Summarize today\'s sales' };

test('phone catchUpReattach: Simple folds a program turn (by: program): no note, no prompt bubble, the waiting reply hidden; a for_owner shows it', async () => {
  const h = phoneReattach({ turn: { ...SNAP, by: 'program' } });
  await h.run();
  assert.deepStrictEqual(h.drawn, [], 'no note, no bubble');
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), true, 'the waiting reply is out of sight');
  assert.strictEqual(h.ra.progHidden, true);
  assert.deepStrictEqual(h.calls, ['feed', 'progress', 'paint'], 'the turn is still followed');
  // ended: finished with its reply (the history read-back decides what shows)
  const e = phoneReattach({ turn: { ...SNAP, by: 'program', text: 'Sales are up', ended: { ok: true } } });
  await e.run();
  assert.deepStrictEqual(e.drawn, []);
  assert.deepStrictEqual(e.calls.at(-1), ['finish', 'Sales are up']);
  // onForOwner: the mark brings the re-attached bubble back
  const fo = cutFrom(mobile, 'function onForOwner(ev) {', 'function onTurnEnd(ev) {');
  const g = new Function('hubTurns', 'moveReplyOut', 'reattaches', 'forOwnerPending', 'ownerMarked', `${fo}; return onForOwner;`)({}, () => {}, h.reattaches, {}, h.ownerMarked);
  h.ra.turnId = 'P1';
  g({ turnId: 'P1', agent: 'forge' });
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), false);
  assert.strictEqual(h.ra.progHidden, false);
});

test('phone catchUpReattach: a by: person turn from another device, Advanced, a missing by and a for_owner already seen are drawn as before', async () => {
  const p = phoneReattach({ turn: { ...SNAP, by: 'person' } });
  await p.run();
  assert.deepStrictEqual(p.drawn.map(d => d[0]), ['note', 'user']);
  assert.strictEqual(p.bubbleEl.classList.contains('chat-view-hidden'), false);
  const adv = phoneReattach({ simple: false, turn: { ...SNAP, by: 'program' } });
  await adv.run();
  assert.deepStrictEqual(adv.drawn.map(d => d[0]), ['note', 'user']);
  assert.strictEqual(adv.bubbleEl.classList.contains('chat-view-hidden'), false);
  const old = phoneReattach({ turn: { ...SNAP } });
  await old.run();
  assert.deepStrictEqual(old.drawn.map(d => d[0]), ['note', 'user']);
  const marked = phoneReattach({ turn: { ...SNAP, by: 'program' }, forOwnerPending: { P1: { reason: '', at: 1 } } });
  await marked.run();
  assert.strictEqual(marked.bubbleEl.classList.contains('chat-view-hidden'), false, 'for_owner first: shown');
});

test('phone: catch-up -> for_owner -> catch-up -> first answer text: the reply stays visible (the owner mark outlives the first catch-up); the snapshot\'s forOwner alone also keeps it shown', async () => {
  const h = phoneReattach({ turn: { ...SNAP, by: 'program' } });
  await h.run();
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), true, 'folded at the first catch-up');
  const fo = cutFrom(mobile, 'function onForOwner(ev) {', 'function onTurnEnd(ev) {');
  const g = new Function('hubTurns', 'moveReplyOut', 'reattaches', 'forOwnerPending', 'ownerMarked', `${fo}; return onForOwner;`)({}, () => {}, h.reattaches, {}, h.ownerMarked);
  g({ turnId: 'P1', agent: 'forge' });
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), false, 'for_owner shows it');
  await h.run();   // a re-attach / reconnect before any answer text: the snapshot here has no mark (an older hub)
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), false, 'not folded again');
  assert.strictEqual(h.ra.progHidden, false);
  h.cur.turn = { ...SNAP, by: 'program', text: 'First words of the answer' };
  await h.run();
  assert.strictEqual(h.bubbleEl.classList.contains('chat-view-hidden'), false, 'still visible with the first answer text');
  assert.deepStrictEqual(h.drawn, [], 'the program prompt stays folded: no note, no prompt bubble');
  // the turn ends: the page's mark goes (onTurnEnd) and a later turn with the same id would not inherit it
  assert.match(cutFrom(mobile, 'function onTurnEnd(ev) {', 'function plain(s) {'), /if \(ev\.turnId\) ownerMarked\.delete\(ev\.turnId\);/);
  // the hub's snapshot carries the mark (turnFor forOwner): a page that never saw the event (reloaded) shows the reply too, and one folded before shows it
  const s = phoneReattach({ turn: { ...SNAP, by: 'program', forOwner: true } });
  await s.run();
  assert.strictEqual(s.bubbleEl.classList.contains('chat-view-hidden'), false);
  assert.deepStrictEqual(s.drawn, []);
  const late = phoneReattach({ turn: { ...SNAP, by: 'program' } });
  await late.run();
  assert.strictEqual(late.bubbleEl.classList.contains('chat-view-hidden'), true);
  late.cur.turn = { ...SNAP, by: 'program', forOwner: true };
  await late.run();
  assert.strictEqual(late.bubbleEl.classList.contains('chat-view-hidden'), false, 'folded, then the snapshot says marked: shown');
});

// ── phone: the busy card of a folded program turn ──
function phoneBusy({ simple = true, noted, busy = true }) {
  const src = cutFrom(mobile, 'function busyCardInfo(agent) {', '// A hub-started turn kept out of sight');
  const turnSrc = cutFrom(mobile, 'const turnOrigins = {};', '// What the busy card says for this agent');
  const full = new Function('chatViewIsHubOrigin', 'chatViewAnswersPerson', 'viewNow', 'ownTurnFor', 'live', 'openTurns', 'chatViewBusyText', 'displayName', 'simpleOn', 'chatViewTaskBusyText',
    `${turnSrc}; ${src}; return { noteTurnOrigin, busyCardInfo };`)(V.chatViewIsHubOrigin, V.chatViewAnswersPerson, () => 'main', () => false, { forge: { busy, activity: 'replying to you', busySince: '2026-11-29T12:00:00Z' } }, {}, V.chatViewBusyText, (n) => n, () => simple, V.chatViewTaskBusyText);
  full.noteTurnOrigin('forge', 'P1', noted.origin || { kind: 'user' }, '2026-11-29T12:00:00Z', noted.by);
  return full;
}

test('phone busyCardInfo: Simple draws the busy card for a folded program turn, in plain words ("Working on a Maestro task", not "Replying to your message")', () => {
  const p = phoneBusy({ noted: { by: 'program' } }).busyCardInfo('forge');
  assert.ok(p, 'a card');
  assert.strictEqual(p.text, 'Working on a Maestro task');
  assert.ok(!/Replying to your message/.test(p.text));
  // the person's own typed turn, another device (by: person), a missing by: no card, as before
  assert.strictEqual(phoneBusy({ noted: { by: 'person' } }).busyCardInfo('forge'), null);
  assert.strictEqual(phoneBusy({ noted: {} }).busyCardInfo('forge'), null);
  // Advanced: a program turn is still shown live (no card)
  assert.strictEqual(phoneBusy({ simple: false, noted: { by: 'program' } }).busyCardInfo('forge'), null);
  // a hub-origin turn: Simple names the task (the easel spec); Advanced keeps its own words
  assert.strictEqual(phoneBusy({ noted: { origin: { kind: 'schedule', label: 'Nightly' }, by: 'program' } }).busyCardInfo('forge').text, 'Working on “Nightly”');
  assert.strictEqual(phoneBusy({ simple: false, noted: { origin: { kind: 'schedule', label: 'Nightly' }, by: 'program' } }).busyCardInfo('forge').text, 'Working on a scheduled task: Nightly');
});

// ── desktop: onHubTurnStart ──
async function deskStart({ by, simple = true, view = 'main', fold = false, origin = { kind: 'user' }, hubForOwnerPending = {}, busyRun = {}, chatOver = {} }) {
  const bubbles = [], notices = [], cards = [], runs = [], attrs = [];
  const chat = { id: 'c1', agent: 'forge', messages: [], historyLoaded: Promise.resolve(), status: 'idle', ...chatOver };
  const ctx = vm.createContext({
    activeTurnStart() {}, openTurns: {}, busyRun, chatViewIsHubOrigin: V.chatViewIsHubOrigin, chatViewAnswersPerson: V.chatViewAnswersPerson, simpleOn: () => simple, hubTurns: {}, setAgentLive() {}, hubOriginLabel: () => 'Update',
    findSoloChat: () => chat, chats: { c1: chat }, foldSamePrompt: () => false, chatViewGet: () => view, localStorage: {}, foldAutoOn: () => fold,
    autoKindOfOrigin: A.autoKindOfOrigin, foldIsTidyOrigin: () => false, foldHideTidy() {}, autoInfoOf: () => ({ kind: 'task', label: 'Update' }),
    foldBuildCard: (panel, o) => { const c = { wrap: { classList: { add: (x) => c.cls.push(x) } }, cls: [], body: {}, setLine() {}, opts: o }; cards.push(c); return c; }, soloRunLive: (c, o, s, id) => runs.push(id), autoScroll() {},
    appendMessage: (cid, role, text) => { bubbles.push([role, text]); return `m${bubbles.length}`; }, setMessageTime() {}, msgTimeLabel: () => 't', appendSystemNotice: (cid, t) => notices.push(t), hubTurnNotice: () => '⚡ notice',
    hubTurnCards: {}, hubForOwnerPending, hubMoveReplyOut(c) { c.moved = true; }, busyCardKeepLast() {}, busyCardRefresh() {}, catchUpTurn() {}, setStatus() {}, markTabUnread() {},
    turnTrack: () => ({ items: new Map() }), turnActivityApply() {}, paintTurn() {}, imageGalleryHtml: () => '', savedImageUrls: () => [], autoOwnOrigin: A.autoOwnOrigin,
    document: { getElementById: (id) => ({ setAttribute: (k, v) => attrs.push([id, k, v]), removeAttribute: (k) => attrs.push([id, '-' + k]), insertAdjacentHTML() {} }) }, window: {}, qomOwnsTurn: () => false,
  });
  vm.runInContext(`${extractApp('onHubTurnStart')}\nthis.f = onHubTurnStart;`, ctx);
  await ctx.f({ turnId: 'P1', agent: 'forge', origin, ...(by ? { by } : {}), message: 'Summarize today\'s sales', startedAt: '2026-11-29T12:00:00Z' });
  return { bubbles, notices, cards, runs, chat, attrs, busyRun, hubTurnCards: ctx.hubTurnCards, hubTurns: ctx.hubTurns };
}

test('desktop onHubTurnStart: Simple folds an origin-less program turn (by: program) into a hidden "Message from a program" card, counted in the run line; no notice', async () => {
  for (const fold of [false, true]) {
    const r = await deskStart({ by: 'program', fold });
    assert.strictEqual(r.cards.length, 1, `fold ${fold}: a card`);
    assert.ok(r.cards[0].cls.includes('chat-view-hidden'), 'hidden');
    assert.strictEqual(r.cards[0].opts.kind, 'notice');
    assert.strictEqual(r.cards[0].opts.label, 'Message from a program');
    assert.deepStrictEqual(r.runs, [], 'Simple: no run line while the turn runs (the working line is the one line)');
    assert.strictEqual(JSON.stringify(r.hubTurns.P1.runLater), JSON.stringify([{ kind: 'user' }, '2026-11-29T12:00:00Z', 'P1']), 'the quiet run line counts it once the turn ends');
    assert.deepStrictEqual(r.notices, [], 'no "sent from another device"');
    assert.ok(r.chat.messages.every(m => m.hidden === true), 'its messages are kept out of the saved chat view');
    assert.deepStrictEqual(r.attrs.at(-2).slice(1), ['-data-own'], 'a program\'s prompt is not stamped as the person\'s');
    assert.deepStrictEqual(r.attrs.at(-1).slice(1), ['data-hub', '1']);
    assert.strictEqual(r.busyRun.forge.own, false, 'the busy card path, not a live bubble');
  }
  // the whole conversation is hidden with the card; marked for the owner first: the reply leaves the card
  const o = await deskStart({ by: 'program', hubForOwnerPending: { P1: { reason: '', at: 1 } } });
  assert.strictEqual(o.cards[0].moved, true, 'for_owner: the reply moves out');
});

test('desktop onHubTurnStart: a by: person turn from another device, Advanced, a missing by and the restart delivery are as before', async () => {
  const p = await deskStart({ by: 'person' });
  assert.deepStrictEqual(p.cards, [], 'no card');
  assert.deepStrictEqual(p.bubbles.map(b => b[0]), ['user', 'assistant'], 'the person\'s bubble and the reply');
  assert.deepStrictEqual(p.notices, ['⚡ notice']);
  assert.ok(p.attrs.some(([, k]) => k === 'data-own'));
  assert.strictEqual(p.busyRun.forge.own, true);
  for (const o of [{ by: 'program', simple: false }, { by: undefined, simple: true }]) {
    const r = await deskStart(o);
    assert.deepStrictEqual(r.cards, [], JSON.stringify(o));
    assert.deepStrictEqual(r.bubbles.map(b => b[0]), ['user', 'assistant'], JSON.stringify(o));
    assert.deepStrictEqual(r.runs, []);
  }
  const held = await deskStart({ by: 'program', origin: { kind: 'user', answersPerson: true } });
  assert.deepStrictEqual(held.cards, []);
  assert.deepStrictEqual(held.runs, []);
});

// ── desktop: catchUpTurn (re-attach) and onHubForOwner ──
async function deskCatchUp({ simple = true, turn, hubForOwnerPending = {}, hubOwnerMarked = new Set() }) {
  const fetched = { turn };
  const hidden = new Set();
  const el = { classList: { add: (c) => hidden.add(c), remove: (c) => hidden.delete(c) } };
  const ra = { msgId: 'msg1', content: null, partial: '', items: new Map(), workers: new Set(), turnId: null };
  const chat = { id: 'c1', agent: 'forge', reattach: ra, controller: null };
  const calls = [];
  const ctx = vm.createContext({
    chats: { c1: chat }, fetchTurn: async () => ({ turn: fetched.turn }), applyTurnNotify() {}, hubTurns: {}, turnMatchesReattach: () => true, turnTrack: () => ({ items: new Map(), msgId: 'msg1' }),
    turnActivityApply() {}, turnWorkerUpsert() {}, setReasoning() {}, applyTurnProgress() {}, showQuestionModal: () => Promise.resolve(), paintReattach: () => calls.push('paint'), reattachLine: () => 'line',
    finishReattach: (id, text) => calls.push(['finish', text]), withNotice: (a, b) => b, simpleOn: () => simple, chatViewAnswersPerson: V.chatViewAnswersPerson, hubForOwnerPending, hubOwnerMarked,
    document: { getElementById: (id) => (id === 'msg1' ? el : null) },
  });
  vm.runInContext(`${extractApp('catchUpTurn')}\nthis.f = catchUpTurn;`, ctx);
  await ctx.f('c1');
  return { hidden, calls, ra, chat, el, fetched, again: () => ctx.f('c1'), hubOwnerMarked, forOwner: (ev) => {
    const c2 = vm.createContext({ hubTurnCards: {}, hubTurns: {}, hubMoveReplyOut() {}, findSoloChat: () => chat, AGENTS: [], ownerNoticeAddFor() {}, activeChat: 'c1', hubForOwnerPending: {}, hubOwnerMarked, document: { getElementById: (id) => (id === 'msg1' ? el : null) } });
    vm.runInContext(`${extractApp('onHubForOwner')}\nthis.f = onHubForOwner;`, c2);
    c2.f(ev);
  } };
}

test('desktop catchUpTurn: Simple hides the waiting reply of a re-attached program turn (by: program); a for_owner brings it back', async () => {
  const h = await deskCatchUp({ turn: { turnId: 'P1', origin: { kind: 'user' }, by: 'program', activity: [], workers: [], startedAt: '2026-11-29T12:00:00Z' } });
  assert.ok(h.hidden.has('chat-view-hidden'), 'hidden');
  assert.strictEqual(h.ra.progHidden, true);
  h.forOwner({ turnId: 'P1', agent: 'forge' });
  assert.ok(!h.hidden.has('chat-view-hidden'), 'shown once marked for the owner');
  assert.strictEqual(h.ra.progHidden, false);
});

test('desktop catchUpTurn: by: person, Advanced, no by and an already-seen for_owner leave the reply visible', async () => {
  for (const o of [{ turn: { turnId: 'P1', origin: { kind: 'user' }, by: 'person' } }, { simple: false, turn: { turnId: 'P1', origin: { kind: 'user' }, by: 'program' } }, { turn: { turnId: 'P1', origin: { kind: 'user' } } },
    { turn: { turnId: 'P1', origin: { kind: 'user' }, by: 'program' }, hubForOwnerPending: { P1: { reason: '', at: 1 } } }]) {
    const h = await deskCatchUp(o);
    assert.ok(!h.hidden.has('chat-view-hidden'), JSON.stringify(o));
  }
});

test('desktop: catch-up -> for_owner -> catch-up -> first answer text: the reply stays visible; the snapshot\'s forOwner alone also keeps it shown', async () => {
  const base = { turnId: 'P1', origin: { kind: 'user' }, by: 'program', activity: [], workers: [], startedAt: '2026-11-29T12:00:00Z' };
  const h = await deskCatchUp({ turn: base });
  assert.ok(h.hidden.has('chat-view-hidden'), 'folded at the first catch-up');
  h.forOwner({ turnId: 'P1', agent: 'forge' });
  assert.ok(!h.hidden.has('chat-view-hidden'), 'for_owner shows it');
  assert.strictEqual(h.hubOwnerMarked.has('P1'), true, 'the page keeps the mark');
  await h.again();   // re-attach / reconnect before any answer text (a snapshot without the mark: an older hub)
  assert.ok(!h.hidden.has('chat-view-hidden'), 'not folded again');
  assert.strictEqual(h.ra.progHidden, false);
  h.fetched.turn = { ...base, text: 'First words of the answer' };
  await h.again();
  assert.ok(!h.hidden.has('chat-view-hidden'), 'still visible with the first answer text');
  // the turn's end clears the page's mark
  assert.match(app, /function onHubTurnEnd\(ev\) \{\n\s+const endedRun = busyRun\[ev\.agent\];\n\s+if \(ev\.turnId\) hubOwnerMarked\.delete\(ev\.turnId\);/);
  // the snapshot's mark alone (a reloaded page never saw the event): shown; folded before and then marked by the snapshot: shown
  const s = await deskCatchUp({ turn: { ...base, forOwner: true } });
  assert.ok(!s.hidden.has('chat-view-hidden'));
  const late = await deskCatchUp({ turn: base });
  assert.ok(late.hidden.has('chat-view-hidden'));
  late.fetched.turn = { ...base, forOwner: true };
  await late.again();
  assert.ok(!late.hidden.has('chat-view-hidden'), 'the snapshot says marked: shown');
});

test('desktop: the busy-origin fetch records a program turn as not the person\'s own in Simple (and as a program turn)', () => {
  assert.match(app, /if \(t\.origin\.kind === 'user' && t\.by === 'program' && typeof simpleOn === 'function' && simpleOn\(\) && !\(typeof chatViewAnswersPerson === 'function' && chatViewAnswersPerson\(t\.origin\)\)\) \{ busyRun\[agent\]\.own = false; busyRun\[agent\]\.prog = true; \}/);
});

test('desktop onHubTurnStart: busyRun.own and prog are set in one assignment (a program turn in Simple: own false, prog true)', async () => {
  const r = await deskStart({ by: 'program' });
  assert.strictEqual(r.busyRun.forge.own, false);
  assert.strictEqual(r.busyRun.forge.prog, true);
  const p = await deskStart({ by: 'person' });
  assert.ok(!('prog' in p.busyRun.forge));
  const held = await deskStart({ by: 'program', origin: { kind: 'user', answersPerson: true } });
  assert.strictEqual(held.busyRun.forge.own, true);
  assert.ok(!('prog' in held.busyRun.forge));
  assert.doesNotMatch(app, /busyRun\[ev\.agent\]\.own = false/, 'no second assignment');
});

test('desktop busyCardState / agentDoingNow: a folded program turn (prog) says "Working on a Maestro task", not "Replying to your message"; a hub turn keeps its words', () => {
  const run = { turnId: 'P1', origin: { kind: 'user' }, since: 1, own: false, prog: true };
  const mk = (r) => {
    const ctx = vm.createContext({
      chatViewGet: () => 'main', localStorage: {}, busyRun: { forge: r }, agentStatus: { forge: { busy: true, activity: 'replying to you' } }, localBusy: new Set(), chatViewBusyText: V.chatViewBusyText, agentDisplayName: (n) => n,
      chatViewWaiting: () => '', chatViewStep: () => '', chatViewStepsNewest: () => null, agentSteps: {}, busyOriginFetch() {},
    });
    vm.runInContext(`${extractApp('agentDoingNow')}\n${extractApp('busyCardState')}\nthis.s = busyCardState; this.d = agentDoingNow;`, ctx);
    return ctx;
  };
  const chat = { id: 'c1', agent: 'forge' };
  const c = mk(run);
  assert.strictEqual(c.s(chat).text, 'Working on a Maestro task');
  assert.strictEqual(c.d('forge').words, 'Working on a Maestro task');
  const hub = mk({ turnId: 'H1', origin: { kind: 'schedule', label: 'Nightly' }, since: 1, own: false });
  assert.strictEqual(hub.s(chat).text, 'Working on a scheduled task: Nightly');
  assert.strictEqual(mk({ turnId: 'U1', origin: { kind: 'user' }, since: 1, own: true }).s(chat), null);
});
