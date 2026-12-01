'use strict';
// Simple mode on the phone keeps the hub's own traffic out of the chat: it uses the main view (run lines and the busy card come
// back), a run line opens Tasks instead of unfolding raw turns, the busy card and the working box never show tool names, JSON or
// raw reasoning, a hub-started prompt is never the person's bubble, and another agent's interjection is never shown.
// Advanced (normal mode) gives the same outputs as before for the same inputs. Functions are cut out of mobile.js and run with stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const V = require('../lib/ui-chat-view');
const A = require('../lib/ui-auto-turns');
const T = require('../lib/ui-msg-time');
const hubSimple = require('../lib/ui-simple.js');

const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
const cut = (from, to) => { const a = js.indexOf(from); assert.ok(a >= 0, from); const b = js.indexOf(to, a + from.length); assert.ok(b > a, to); return js.slice(a, b); };
const block = cut('// ── Simple mode: phone ──', '// ── end Simple mode: phone ──');

// The Simple block in a vm (the real lib/ui-simple.js); `classes` holds the html element's classes (mm-simple = Simple on).
function simpleBox(extra = {}) {
  const store = new Map();
  const classes = new Set(['mm-simple']);
  const ctx = {
    window: { hubSimple, localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) } },
    document: { documentElement: { classList: { contains: c => classes.has(c) } }, getElementById: () => null },
    agentByName: () => null, effortSupported: () => false, chatViewIsHubOrigin: V.chatViewIsHubOrigin, ...extra,
  };
  vm.createContext(ctx);
  vm.runInContext(block, ctx);
  return { ctx, classes, store };
}

// ── a small DOM ──
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.parentNode = null; this.attrs = {}; this.className = ''; this._text = ''; this.hidden = false; this.handlers = {}; this.dataset = {}; this.title = ''; }
  get classList() { const s = this; return { contains: (c) => s.className.split(/\s+/).includes(c), add: (c) => { if (!s.classList.contains(c)) s.className = `${s.className} ${c}`.trim(); }, remove: (c) => { s.className = s.className.split(/\s+/).filter(x => x && x !== c).join(' '); } }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.children.push(c); return c; }
  append(...n) { n.forEach((x) => this.appendChild(x)); }
  remove() { if (this.parentNode) { const c = this.parentNode.children; c.splice(c.indexOf(this), 1); this.parentNode = null; } }
  set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); }
  async click() { for (const h of this.handlers.click || []) await h(); }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) + 1] || null : null; }
  get previousElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) - 1] || null : null; }
  all(cls) { const out = []; const walk = (e) => { for (const c of e.children) { if (c.classList.contains(cls)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelectorAll(sel) { const m = /^:scope > \.(\S+)$/.exec(sel); if (m) return this.children.filter((c) => c.classList.contains(m[1])); return this.all(sel.replace(/^\./, '')); }
}

// ── 1. the main view ──
test('Simple reads the chat view as "main" (even with a stored "all"), writes nothing; Advanced keeps its stored choice', () => {
  const chatViewGet = (st) => (st && st.getItem('hub-chat-view') === 'all' ? 'all' : 'main');
  const { ctx, classes, store } = simpleBox({ chatViewGet });
  vm.runInContext(cut('// Simple uses the main view', '// A live hub-started turn: the page'), ctx);
  store.set('hub-chat-view', 'all');
  assert.strictEqual(ctx.chatViewGet(ctx.window.localStorage), 'main');
  assert.strictEqual(store.get('hub-chat-view'), 'all', 'the stored choice is untouched');
  classes.delete('mm-simple');
  assert.strictEqual(ctx.chatViewGet(ctx.window.localStorage), 'all', 'Advanced: the stored choice');
  store.delete('hub-chat-view');
  assert.strictEqual(ctx.chatViewGet(ctx.window.localStorage), 'main');
  // the Agent work toggle lives in the ⋮ menu, which Simple hides
  assert.match(html, /<button id="menu-agentwork" class="chat-only">/);
  assert.match(html, /html\.mm-simple \.topbar, html\.mm-simple #chat-meta, html\.mm-simple #tabbar, html\.mm-simple #tab-activity, html\.mm-simple #menu,/);
});

// ── 2. run lines ──
const RUN = { role: 'hidden_run', ts: '2026-11-24T08:09:00.000Z', last_ts: '2026-11-24T08:17:00.000Z', turns: 4, kinds: [{ kind: 'consultation', from: 'Beacon', n: 4 }], content: '' };
function runHarness({ simple }) {
  const src = [cut('let renderTarget = null;', 'function scrollChat('), cut('function makeFoldHeader(', 'function addFromLine('), cut('function addFromLine(', '// The card\'s line once its reply left it'),
    cut('// One automatic turn as a closed card;', '// The page before what is loaded')].join('\n');
  const box = new El('div');
  const urls = [], nav = [], drawn = [];
  const turns = [{ ts: RUN.ts, role: 'user', content: '[Consultation from agent "Beacon"] raw question', origin: { kind: 'consultation', from: 'Beacon' } }, { ts: RUN.ts, role: 'assistant', content: 'raw answer' }];
  const f = new Function('document', 'chatEl', 'api', 'chatViewRunText', 'chatViewRunParts', 'chatViewRunUrl', 'chatViewRunKey', 'chatViewRunOpenKey', 'chatViewRunKindOf', 'chatViewRunAdd', 'autoGroupHistory', 'autoCardKind', 'msgTimeLines', 'simpleOn', 'timeLabel', 'renderEntryImpl', 'busyCard', 'toggleAgentWork', 'navigate', 'autoTidyRun', 'openTasksAt', 'chatViewTaskRunText', 'chatViewRunTarget', 'displayName',
    `let current = 'scout', lastHistoryCard = null, chatHistory = []; const busyCardEl = busyCard; function renderEntry(m, t) { renderEntryImpl(m, t, bubbleHost()); }
     ${src}; return { renderRunLine };`)(
    { createElement: (t) => new El(t) }, () => box, async (url) => { urls.push(url); return { ok: true, status: 200, json: async () => ({ history: turns }) }; },
    V.chatViewRunText, V.chatViewRunParts, V.chatViewRunUrl, V.chatViewRunKey, V.chatViewRunOpenKey, V.chatViewRunKindOf, V.chatViewRunAdd, A.autoGroupHistory, A.autoCardKind, T.msgTimeLines, () => simple, () => 't',
    (m, t, host) => { drawn.push(m); const e = new El('div'); e.className = `msg ${m.role}`; e.textContent = m.content; host.appendChild(e); }, null, () => {}, (name) => nav.push(name), () => null, (id) => nav.push('tasks'), V.chatViewTaskRunText, V.chatViewRunTarget, (n) => n);
  return { f, box, urls, nav, drawn };
}

test('run line in Simple: the same words, labelled "See this work in Tasks"; a press opens Tasks and never fills raw turns', async () => {
  const s = runHarness({ simple: true });
  const wrap = s.f.renderRunLine(RUN, s.box);
  const line = wrap.children[0], body = wrap.children[1];
  assert.strictEqual(line.tag, 'button');
  assert.strictEqual(line.getAttribute('aria-label'), 'See this work in Tasks');
  assert.strictEqual(line.getAttribute('aria-expanded'), null, 'nothing unfolds here');
  assert.strictEqual(line.children[0].textContent, '›', 'the desktop\'s › sign, not the ▸ chevron');
  assert.strictEqual(line.children[1].textContent + line.children[2].textContent, '4 consultations from Beacon' + line.children[2].textContent);
  await line.click();
  assert.deepStrictEqual(s.nav, ['tasks']);
  assert.deepStrictEqual(s.urls, [], 'no turns fetched');
  assert.strictEqual(body.hidden, true);
  assert.strictEqual(body.children.length, 0, 'no raw turns');
  assert.strictEqual(s.drawn.length, 0);
  assert.ok(!/raw question|raw answer/.test(wrap.textContent));
  await line.click();
  assert.deepStrictEqual(s.nav, ['tasks', 'tasks'], 'every press opens Tasks');
  // normal mode: the same words, and a press unfolds the turns as before
  const n = runHarness({ simple: false });
  const nw = n.f.renderRunLine(RUN, n.box);
  const nl = nw.children[0];
  assert.strictEqual(nl.children[1].textContent + nl.children[2].textContent, line.children[1].textContent + line.children[2].textContent, 'same words');
  assert.strictEqual(nl.title, line.title);
  assert.strictEqual(nl.getAttribute('aria-label'), null);
  assert.strictEqual(nl.getAttribute('aria-expanded'), 'false');
  assert.match(nl.textContent, /^▸4 consultations from Beacon · /);
  await nl.click();
  assert.deepStrictEqual(n.nav, []);
  assert.strictEqual(n.urls.length, 1);
  assert.strictEqual(nl.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(nw.children[1].hidden, false);
  assert.ok(nw.children[1].textContent.length > 0, 'the turns are drawn in Advanced');
});

// ── 3. the busy card ──
function mkBox() {
  return { children: [], appendChild(e) { const i = this.children.indexOf(e); if (i >= 0) this.children.splice(i, 1); this.children.push(e); e.parentNode = this; }, get lastElementChild() { return this.children[this.children.length - 1] || null; }, get firstElementChild() { return this.children[0] || null; } };
}
function mkEl() {
  const cl = new Set();
  return { parentNode: null, attrs: {}, children: [], handlers: {}, classList: { add: (c) => cl.add(c), remove: (c) => cl.delete(c), contains: (c) => cl.has(c) }, className: '', textContent: '', setAttribute(k, v) { this.attrs[k] = v; },
    append(...n) { for (const x of n) { x.parentNode = this; this.children.push(x); } }, addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); },
    remove() { if (this.parentNode) { const c = this.parentNode.children; c.splice(c.indexOf(this), 1); this.parentNode = null; } },
    get nextElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) + 1] || null : null; } };
}
function busyText({ simple, live, origin, steps, waiting }) {
  const src = cut('function busyCardInfo(agent)', '// A hub-started turn kept out of sight');
  const box = mkBox();
  const now = Date.parse('2026-11-29T12:36:30Z');
  const turnSteps = { forge: steps || V.chatViewStepsNew() };
  const tasksOpened = [];
  const mod = new Function('chatViewTaskBusyText', 'openTasksAt', 'busyStopPress', 'viewNow', 'ownTurnFor', 'live', 'turnOrigins', 'openTurns', 'chatViewBusyText', 'chatViewElapsed', 'displayName', 'chatEl', 'scrollChat', 'document', 'setInterval', 'clearInterval', 'MutationObserver', 'Date', 'chatViewWaiting', 'chatViewStep', 'turnSteps', 'chatViewStepsNewest', 'simpleOn',
    `let screen = 'chat', current = 'forge'; ${src}; return { paintBusyCard };`)(
    V.chatViewTaskBusyText, (id) => tasksOpened.push(id), () => {}, () => 'main', () => false, live, { forge: { turnId: 'T1', origin, hub: true, since: Date.parse('2026-11-29T12:00:00Z') } }, { forge: ['T1'] }, V.chatViewBusyText, V.chatViewElapsed,
    (n) => ({ maestro: 'Maestro', forge: 'Forge' })[n] || '', () => box, () => {}, { createElement: () => mkEl() }, () => 1, () => {}, undefined, { now: () => now, parse: Date.parse },
    waiting || V.chatViewWaiting, V.chatViewStep, turnSteps, V.chatViewStepsNewest, () => simple);
  mod.paintBusyCard();
  const c = box.children.filter(x => x.className === 'chat-busy-card');
  return c.length ? (c[0].children.length ? c[0].children[0].textContent : c[0].textContent) : null;   // Simple: the words are the first button
}

test('busy card in Simple: the words and the time, plus only who it waits on; never a tool name, its input or JSON', () => {
  const origin = { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: Fix the composer' };
  const steps = V.chatViewStepsNew();
  V.chatViewStepsOn(steps, 'T1', { kind: 'tool', status: 'running', tool: 'Bash', summary: '{"command":"git status --short"}', callId: 'c1' });
  const live = { forge: { busy: true, busySince: '2026-11-29T12:00:00Z', activity: 'hand-off from maestro' } };
  const simpleText = busyText({ simple: true, live, origin, steps });
  assert.strictEqual(simpleText, 'Working on “Fix the composer” for Maestro · 36\xa0min');   // the task is named (the easel spec); changed: a no-break space joins the number and its unit
  assert.ok(!/Bash|command|\{|running/.test(simpleText));
  // normal mode, the same inputs: unchanged (the step with its summary, the ⏳)
  assert.strictEqual(busyText({ simple: false, live, origin, steps }), '⏳ Working on a task from Maestro · 36 min · running a command: {"command":"git status --short"}');
  // a helper runs: Simple adds the plain "waiting on" words (and still no tool)
  const withHelper = { ...live, 'w-1': { busy: true, busySince: '2026-11-29T12:30:00Z', worker: true, parent: 'forge', label: 'part2 phone page' } };
  const t2 = busyText({ simple: true, live: withHelper, origin, steps });
  assert.strictEqual(t2, `Working on “Fix the composer” for Maestro · 36\xa0min · ${V.chatViewWaiting('forge', withHelper, Date.parse('2026-11-29T12:36:30Z'), (n) => ({ maestro: 'Maestro', forge: 'Forge' })[n] || '')}`);
  assert.match(t2, /waiting on 1 helper \(part2 phone page, 6 min\)/);
  assert.ok(!/Bash|\{/.test(t2));
  // the Simple CSS draws it as a quiet line
  assert.match(html, /html\.mm-simple \.chat-busy-card \{ align-self: center; color: var\(--text-tertiary\); font-size: 14px; background: none; border: 0; \}/);
});

// ── 4. the working box ──
function thinkHarness() {
  const kids = [];
  const timers = [];
  const mkThinkBox = () => {
    const parts = { '.st-head': { textContent: 'Working…' }, '.st-consult': { textContent: '', hidden: true } };
    const b = { className: '', innerHTML: '', setAttribute() {}, querySelector: (sel) => parts[sel] || null, remove() { const i = kids.indexOf(b); if (i >= 0) kids.splice(i, 1); }, parts,
      appendChild() { throw new Error('nothing is appended to the box'); } };
    return b;
  };
  const el = { isConnected: true, querySelector: () => kids[0] || null, insertBefore: (n) => { kids.unshift(n); }, firstChild: null };
  const made = [];
  const { ctx, classes } = simpleBox({ current: 'forge', scrollChat() {}, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  ctx.document.createElement = () => { const b = mkThinkBox(); made.push(b); return b; };
  const holder = { agent: 'forge', bubble: { el }, startedAt: Date.now() - 3 * 60000 - 5000 };
  return { ctx, classes, holder, kids, timers, made };
}

test('working box in Simple: "Working…" with the time, never the raw reasoning; the helper line stays; one timer a minute', () => {
  const w = thinkHarness();
  w.holder.rsn = { live: true, text: 'SECRET raw reasoning about the plan\n**Heading** and more' };
  w.ctx.simpleThinkPaint(w.holder);
  const box = w.kids[0];
  assert.ok(box, 'the box shows while it works');
  assert.ok(!/st-lines/.test(box.innerHTML), 'no reasoning lines element');
  assert.ok(!/SECRET|Heading|Thinking/.test(box.innerHTML));
  assert.strictEqual(box.parts['.st-head'].textContent, 'Working… 3\xa0min');   // changed: a no-break space joins the number and its unit
  assert.ok(!/SECRET/.test(JSON.stringify(box.parts)));
  w.holder.rsn.text += '\nmore SECRET';
  w.ctx.simpleThinkPaint(w.holder); w.ctx.simpleThinkPaint(w.holder);
  assert.strictEqual(w.timers.length, 1, 'one timer at a time');
  assert.strictEqual(w.timers[0].ms, 60000, 'at most once a minute');
  // a helper consult: the plain line
  w.ctx.simpleConsultSet(w.holder, 'Asking a helper…', 'w1');
  assert.strictEqual(box.parts['.st-consult'].textContent, 'Asking a helper…');
  assert.strictEqual(box.parts['.st-consult'].hidden, false);
  // the timer fires: the box repaints (and arms the next one); once it is gone the timer stops
  w.timers[0].fn();
  assert.strictEqual(w.timers.length, 2);
  w.ctx.simpleTurnOver(w.holder);
  assert.strictEqual(w.kids.length, 0);
  w.timers[1].fn();
  assert.strictEqual(w.timers.length, 2, 'no timer once the turn is over');
  // Advanced: nothing at all
  const a = thinkHarness();
  a.classes.delete('mm-simple');
  a.holder.rsn = { live: true, text: 'x' };
  a.ctx.simpleThinkPaint(a.holder);
  assert.strictEqual(a.kids.length, 0);
});

test('the raw running-tool status line (feedStatus in .reattach) is hidden in Simple', () => {
  assert.match(js, /ra\.line = document\.createElement\('div'\); ra\.line\.className = 'reattach';/);
  assert.match(js, /const what = \(!running && phase\) \|\| feedStatus\(ra\.feed\)/);
  const css = /<style id="simple-css">([\s\S]*?)<\/style>/.exec(html)[1];
  assert.match(css, /html\.mm-simple \.reattach, html\.mm-simple \.ij-seg \.note\.interject \{ display: none !important; \}/);
  assert.match(css, /html\.mm-simple \.rsn,|html\.mm-simple \.rsn\b/, 'the reasoning panel is hidden too');
});

// ── 5. interjections ──
const NOTE = '[OPERATOR INTERJECTION]: [Note from agent "maestro" on hand-off ho-12 — not a message from the owner] please also check the tests';
const OWN = '[OPERATOR INTERJECTION]: please also check the tests';
test('history in Simple: another agent\'s interjection (source "agent", or the old text form) is left out; the person\'s own stays', () => {
  const notes = [];
  const { ctx, classes } = simpleBox({ addNote: (t) => { notes.push(t); return { classList: { add() {} } }; } });
  const entry = (content, source, from) => ({ role: 'user', ts: '2026-11-29T12:00:00Z', content, interjection: { id: 'ij1', transport: 'live', ...(source ? { source } : {}), ...(from ? { from } : {}) } });
  // changed (trusted notes only): source agent hides only with a sender (a hand-off note); without one it is an API token (the person's script)
  assert.strictEqual(ctx.simpleHubEntry(entry('Look at this too', 'agent', 'maestro'), ''), true, 'source agent with a sender: hidden whatever the text');
  assert.strictEqual(ctx.simpleHubEntry(entry(NOTE, 'agent'), ''), false, 'source agent without a sender: shown, whatever the text');
  assert.strictEqual(ctx.simpleHubEntry(entry(NOTE), ''), true, 'an old entry: known by its text');
  assert.strictEqual(ctx.simpleHubEntry(entry(NOTE.replace('[OPERATOR INTERJECTION]: ', '')), ''), true);
  assert.strictEqual(ctx.simpleHubEntry(entry(OWN, 'person'), ''), false, 'the person\'s own: drawn as their bubble');
  assert.strictEqual(ctx.simpleHubEntry(entry(OWN), ''), false);
  assert.strictEqual(ctx.simpleHubEntry({ role: 'user', content: 'Hello' }, ''), false);
  assert.deepStrictEqual(notes, [], 'no muted line for a hidden note');
  classes.delete('mm-simple');
  assert.strictEqual(ctx.simpleHubEntry(entry(NOTE, 'agent', 'maestro'), ''), false, 'Advanced: drawn as before');
  // renderEntry asks simpleHubEntry first, before any interjection drawing
  const re = cut('function renderEntry(m, time', '} else if (m.role === \'assistant\') {');
  assert.ok(re.indexOf('simpleHubEntry(m, time)') < re.indexOf('interjectionView(m)'));
});

function ijHarness(simple) {
  const { ctx, classes } = simpleBox();
  if (!simple) classes.delete('mm-simple');
  const src = cut('function feedUpsert(holder, item) {', '// Worker text:');
  const feed = { items: new Map(), byWorker: new Map(), local: false };
  let paints = 0;
  const f = new Function('holderFeed', 'paintReply', 'savedImageUrls', 'placeOf', 'paintFeed', 'wkTrack', 'simpleIjHidden', 'wkSeen', `${src}; return feedUpsert;`)(
    () => feed, () => { paints++; }, () => [], () => 0, () => {}, () => {}, ctx.simpleIjHidden, new Map());
  return { up: (item) => f({ agent: 'forge' }, item), feed, paints: () => paints };
}
test('live in Simple: an interjection item from another agent is never drawn; the person\'s own is; Advanced draws both as before', () => {
  const items = [
    { kind: 'interjection', id: 'i1', message: 'Look at this too', priority: 'normal', ts: 't', ijId: 'a', source: 'agent', from: 'maestro' },
    { kind: 'interjection', id: 'i2', message: NOTE, priority: 'normal', ts: 't', ijId: 'b' },   // an older hub: no source, the text says it
    { kind: 'interjection', id: 'i3', message: 'please also check the tests', priority: 'normal', ts: 't', ijId: 'c', source: 'person' },
    { kind: 'interjection', id: 'i4', message: 'and the docs', priority: 'normal', ts: 't', ijId: 'd' },
  ];
  const s = ijHarness(true);
  for (const it of items) s.up(it);
  assert.deepStrictEqual([...s.feed.ijs.keys()], ['i3', 'i4']);
  assert.strictEqual(s.paints(), 2, 'a hidden one does not even repaint');
  assert.strictEqual(s.up(items[0]), null);
  const n = ijHarness(false);
  for (const it of items) n.up(it);
  assert.deepStrictEqual([...n.feed.ijs.keys()], ['i1', 'i2', 'i3', 'i4']);
  assert.strictEqual(n.feed.ijs.get('i2').text, NOTE);
});

// ── 6. a live hub turn start ──
function turnHarness({ simple, fold = false, view = 'main' }) {
  const src = cut('function onTurnStart(ev) {', 'function onTurnDelta(ev) {');
  const unhide = cut('function unhideHubTurn(', 'function onTurnStart(ev) {');
  const box = mkBox();
  const el = () => { const e = mkEl(); box.appendChild(e); return e; };
  const hubTurns = {}, userBubbles = [], runLives = [];
  const mkCard = () => ({ wrap: el(), body: mkEl(), line: { textContent: '' } });
  const f = new Function('activeTurnStart', 'openTurns', 'hubTurns', 'setLive', 'noteTurnOrigin', 'ownTurnFor', 'chatOpenFor', 'streams', 'chatHistory', 'samePrompt', 'foldAutoOn',
    'autoKindOfOrigin', 'autoInfoOf', 'reattaches', 'promptRecent', 'cardIsLast', 'makeFoldHeader', 'chatEl', 'timeLabel', 'addNote', 'addUserBubble', 'setBubbleTime', 'msgTimeLabel',
    'addAssistantBubble', 'withRenderTarget', 'originLabel', 'forOwnerPending', 'moveReplyOut', 'catchUpOpenAgent', 'scrollChat', 'paintStatus', 'viewNow', 'chatViewIsHubOrigin',
    'autoCardKind', 'reasoningEnd', 'paintChatStatus', 'busyCardEl', 'savedImageUrls', 'runLive', 'simpleOn',
    `let lastHistoryCard = null; ${unhide}; ${src}; return { onTurnStart };`)(
    () => {}, {}, hubTurns, () => {}, () => {}, () => false, () => true, new Map(), [], () => false, () => fold,
    () => 'hand_off', () => ({ kind: 'hand_off', label: 'Task from Maestro', firstLine: 'x' }), new Map(), () => true, () => false,
    () => mkCard(), () => box, () => 't', () => el(), (text) => { userBubbles.push(text); return el(); }, () => {}, () => 't', () => { const e = el(); return { el: e, body: mkEl() }; },
    (e, fn) => fn(), () => 'Hand-off', {}, () => {}, () => {}, () => {}, () => {}, () => view, V.chatViewIsHubOrigin,
    () => 'hand_off', () => {}, () => {}, null, () => [], (ev) => { runLives.push(ev.turnId); }, () => simple);
  return { f, box, hubTurns, userBubbles, runLives };
}
const BRIEF = { turnId: 'T1', agent: 'forge', origin: { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: Fix it' }, message: '[Hand-off from agent "maestro"] Fix the composer. Files: app.js…', startedAt: '2026-11-29T12:00:00Z' };

test('a live hub turn start in Simple adds no user bubble (the brief), counts it in the run line and hides its reply; normal mode unchanged', () => {
  const s = turnHarness({ simple: true });
  s.f.onTurnStart(BRIEF);
  assert.deepStrictEqual(s.userBubbles, [], 'the hand-off brief is never the person\'s bubble');
  assert.deepStrictEqual(s.runLives, ['T1'], 'the quiet run line counts it (the page\'s runLive draws nothing in Simple until the turn has ended)');
  assert.strictEqual(s.hubTurns.T1.runEv, BRIEF, 'the end draws it');
  assert.ok(s.hubTurns.T1.hiddenEls.length >= 1 && s.hubTurns.T1.hiddenEls.every(e => e.classList.contains('chat-view-hidden')), 'the reply is followed out of sight');
  // the person's own message from another device still shows as theirs
  const own = turnHarness({ simple: true });
  own.f.onTurnStart({ ...BRIEF, origin: { kind: 'user' }, message: 'hello from the laptop' });
  assert.deepStrictEqual(own.userBubbles, ['hello from the laptop']);
  // normal mode (main view): as before, the bubble is added and hidden with the turn
  for (const fold of [false, true]) {
    const n = turnHarness({ simple: false, fold });
    n.f.onTurnStart(BRIEF);
    assert.deepStrictEqual(n.userBubbles, [BRIEF.message]);
    assert.deepStrictEqual(n.runLives, ['T1']);
  }
});

// ── 7. review r1: the person's own message is never hidden by its text; trusted agent notes only; answersPerson; same words ──
const PERSON_NOTE = '[Note from agent "x" — pasted by the person] this is what the other agent said';
function bubbleEl(text) { const e = mkEl(); e.textContent = text; return e; }
// changed (r3): an origin-less entry is no longer matched by its text (shown verbatim)
test('simpleHubEntry: prefix matching only for a hub-origin entry; never origin user/comms or an interjection the hub names', () => {
  const notes = [];
  const { ctx } = simpleBox({ addNote: (t) => { notes.push(t); return { classList: { add() {} } }; }, chatViewIsHubOrigin: V.chatViewIsHubOrigin });
  const u = (content, extra) => ({ role: 'user', ts: '2026-11-29T12:00:00Z', content, ...extra });
  assert.strictEqual(ctx.simpleHubEntry(u(PERSON_NOTE, { origin: { kind: 'user' } }), ''), false, 'the person\'s own: drawn as their bubble');
  assert.strictEqual(ctx.simpleHubEntry(u('[Hand-off from agent "m"] pasted', { origin: { kind: 'comms' } }), ''), false);
  assert.strictEqual(ctx.simpleHubEntry(u('[Scheduled task "x"] pasted', { origin: { kind: 'user' } }), ''), false, 'not relabeled either');
  assert.strictEqual(ctx.simpleHubEntry(u(`[OPERATOR INTERJECTION]: ${PERSON_NOTE}`, { interjection: { id: 'i', source: 'person' } }), ''), false);
  assert.strictEqual(ctx.simpleHubEntry(u(PERSON_NOTE, { origin: { kind: 'hand_off', from: 'maestro' } }), ''), true, 'a hub origin: still hidden');
  assert.strictEqual(ctx.simpleHubEntry(u(PERSON_NOTE), ''), false, 'no origin (archive, older data): shown verbatim');
  assert.strictEqual(ctx.simpleHubEntry(u('[Hand-off from agent "maestro"] pasted'), ''), false, 'no origin, a hand-off brief text: shown verbatim');
  assert.strictEqual(ctx.simpleHubEntry(u('[Hand-off from agent "maestro"] pasted', { origin: { kind: 'hand_off', from: 'maestro' } }), ''), true, 'a hub origin with that text: hidden');
  assert.strictEqual(ctx.simpleHubEntry(u('[Hand-off from agent "maestro"] pasted', { by: 'person' }), ''), false, 'by person: shown');
  assert.deepStrictEqual(notes, []);
});
test('simpleUserBubbleHook: the person\'s outgoing bubble is never hidden or relabeled; only a line marked auto (hub origin) is', () => {
  const { ctx } = simpleBox({ chatEl: () => ({ querySelector: () => null }), chatViewIsHubOrigin: V.chatViewIsHubOrigin });
  const own = bubbleEl(PERSON_NOTE); ctx.simpleUserBubbleHook(own, PERSON_NOTE);
  assert.ok(!own.classList.contains('simple-auto') && !own.classList.contains('simple-auto-hide') && own.textContent === PERSON_NOTE, 'live outgoing: shown');
  const hub = bubbleEl(PERSON_NOTE); ctx.simpleUserBubbleHook(hub, PERSON_NOTE, true);
  assert.ok(hub.classList.contains('simple-auto-hide'), 'a hub line: hidden');
  assert.strictEqual(ctx.simpleAutoProvenance({ kind: 'user' }), false);
  assert.strictEqual(ctx.simpleAutoProvenance({ kind: 'comms' }), false);
  assert.strictEqual(ctx.simpleAutoProvenance({ kind: 'hand_off' }), true);
  assert.strictEqual(ctx.simpleAutoProvenance(undefined), false);   // changed (r3): no origin is not a hub line
  assert.strictEqual(ctx.simpleAutoProvenance({}), false);
  // addUserBubble passes auto only when its caller says so; the person's own send paths never do
  const add = cut('function addUserBubble(text, images, auto) {', 'function addAssistantBubble(');
  assert.match(add, /simpleUserBubbleHook\(d, text, auto === true\)/);
  const withAuto = js.split('\n').filter(l => /addUserBubble\(/.test(l) && /simpleAutoProvenance/.test(l));
  assert.strictEqual(withAuto.length, 3, 'only the archive row, the followed turn and a live hub turn start');
  for (const own2 of ['userEl = addUserBubble(text, images);', 'const userEl = addUserBubble(text, images);', 'const userEl = addUserBubble(text, null);', 'rec.userEl = addUserBubble(rec.text, rec.images);', 'w.userEl = addUserBubble(w.message, w.images || []);'])
    assert.ok(js.includes(own2), own2);
});
test('simpleIjFromAgent (phone): source agent hides only with a sender; no source: the old text form', () => {
  const { ctx } = simpleBox();
  assert.strictEqual(ctx.simpleIjFromAgent('agent', 'x', 'maestro'), true);
  assert.strictEqual(ctx.simpleIjFromAgent('agent', NOTE), false, 'an API token: shown');
  assert.strictEqual(ctx.simpleIjFromAgent('person', NOTE), false);
  assert.strictEqual(ctx.simpleIjFromAgent(undefined, NOTE), true);
  assert.strictEqual(ctx.simpleIjFromAgent(undefined, 'hello'), false);
  assert.strictEqual(ctx.simpleIjHidden({ kind: 'interjection', message: 'from my script', source: 'agent' }), false);
  assert.strictEqual(ctx.simpleIjHidden({ kind: 'interjection', message: 'check X', source: 'agent', from: 'maestro' }), true);
});
test('the turn that answers the person\'s held messages (answersPerson): like their own turn\'s reply in Simple and normal mode, no prompt bubble', () => {
  const HELD = { ...BRIEF, origin: { kind: 'task', label: 'held messages', answersPerson: true }, message: '[Delivery turn] the person wrote while the hub restarted' };
  for (const simple of [true, false]) for (const fold of [false, true]) {
    const r = turnHarness({ simple, fold });
    r.f.onTurnStart(HELD);
    assert.deepStrictEqual(r.userBubbles, [], `${simple}/${fold}: the hub's prompt is never the person's bubble`);
    assert.deepStrictEqual(r.runLives, [], 'not counted into a run line');
    assert.strictEqual(r.hubTurns.T1.card, null, 'not in a card');
    assert.strictEqual(r.hubTurns.T1.hiddenEls, null, 'not hidden from the main view');
    assert.strictEqual(r.box.children.length, 1, 'only the reply bubble (no note)');
    assert.ok(!r.box.children[0].classList.contains('chat-view-hidden'));
  }
  // the same origin without the marker: hidden and counted as before
  const n = turnHarness({ simple: false });
  n.f.onTurnStart({ ...HELD, origin: { kind: 'task', label: 'held messages' } });
  assert.deepStrictEqual(n.runLives, ['T1']);
  assert.match(cut('function onTurnStart(ev) {', 'function onTurnDelta(ev) {'), /typeof chatViewAnswersPerson === 'function' \? chatViewAnswersPerson\(ev\.origin\) : !!\(ev\.origin && ev\.origin\.answersPerson === true\)/);
});
test('the same words as the desktop: "Working… 5 min" (no " · "), and the busy card keeps only "waiting on …" words', () => {
  const { ctx } = simpleBox();
  const t0 = Date.parse('2026-11-29T12:00:00Z');
  assert.strictEqual(ctx.simpleThinkModel(t0, t0 + 5 * 60000).head, 'Working… 5\xa0min');   // changed: a no-break space joins the number and its unit (the desktop's box does the same)
  // the busy card with a chatViewWaiting that gives something else: left out, as on the desktop; "waiting on …" stays
  const origin = { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: Fix it' };
  const live = { forge: { busy: true, busySince: '2026-11-29T12:00:00Z', activity: 'hand-off from maestro' } };
  assert.strictEqual(busyText({ simple: true, live, origin, waiting: () => 'running Bash: {"command":"ls"}' }), 'Working on “Fix it” for Maestro · 36\xa0min');
  assert.strictEqual(busyText({ simple: true, live, origin, waiting: () => 'waiting on Beacon (2 min)' }), 'Working on “Fix it” for Maestro · 36\xa0min · waiting on Beacon (2 min)');
});

// ── 8. review r2: the hub's by:'person' mark on history entries; the re-attach and the restart delivery; the Agent work view ──
// A history load: renderEntry (and the archive rows it hands to renderArchived) with the real Simple block; addUserBubble applies
// the real simpleUserBubbleHook, so a relabeled or hidden bubble shows in the result.
function historyHarness({ simple = true } = {}) {
  const notes = [];
  const box = { children: [], appendChild(e) { this.children.push(e); return e; }, querySelector: () => null };
  const { ctx, classes } = simpleBox({ addNote: (t) => { const e = bubbleEl(t); notes.push(t); box.appendChild(e); return e; }, chatEl: () => box, chatViewIsHubOrigin: V.chatViewIsHubOrigin });
  if (!simple) classes.delete('mm-simple');
  const src = [cut('function renderEntry(m, time', '} else if (m.role === \'assistant\') {') + '} }', cut('function renderArchived(m, time) {', '} else if (m.role === \'assistant\') {') + '} return el; }'].join('\n');
  const addUserBubble = (text, images, auto) => { const d = bubbleEl(text); box.appendChild(d); ctx.simpleUserBubbleHook(d, text, auto === true); return d; };
  const f = new Function('simpleHubEntry', 'simpleAutoProvenance', 'addNote', 'addUserBubble', 'interjectionView', 'interjectionHeld', 'savedImageUrls', 'setBubbleTime', 'originLabel', 'timeLabel', 'viewNow', 'renderRunLine', 'heldDrawn', 'simpleOn',
    `let current = 'forge'; ${src}; return { renderEntry, renderArchived };`)(
    ctx.simpleHubEntry, ctx.simpleAutoProvenance, ctx.addNote, addUserBubble, () => null, () => null, () => [], () => {}, () => 'Hand-off', () => 't', () => 'main', () => {}, new Set(), () => simple);
  const shown = () => box.children.filter(e => !e.classList.contains('simple-auto-hide') && !notes.includes(e.textContent) || e.classList.contains('simple-auto')).map(e => e.textContent);
  return { f, box, notes, shown };
}
const HANDOFF_TEXT = '[Hand-off from agent "maestro"] I pasted this brief to show you';
const JOB_TEXT = '[Job finished] what the job printed, pasted by me';
test('history in Simple: an origin-less entry the hub marks by:"person" is shown verbatim, whatever it starts with (live rows and archive rows)', () => {
  for (const archived of [false, true]) {
    const h = historyHarness();
    for (const content of [HANDOFF_TEXT, JOB_TEXT]) h.f.renderEntry({ role: 'user', ts: '2026-11-29T12:00:00Z', content, by: 'person', ...(archived ? { archived: true } : {}) }, 't');
    const bubbles = h.box.children.filter(e => !h.notes.includes(e.textContent));
    assert.deepStrictEqual(bubbles.map(e => e.textContent), [HANDOFF_TEXT, JOB_TEXT], `${archived ? 'archive' : 'history'}: the person's words, verbatim`);
    assert.ok(bubbles.every(e => !e.classList.contains('simple-auto') && !e.classList.contains('simple-auto-hide')), 'never relabeled or hidden');
    assert.deepStrictEqual(h.notes, [], 'no muted line');
  }
  // old data (no mark, no origin): shown verbatim too (changed r3); a hub origin: still hidden
  for (const archived of [false, true]) {
    const old = historyHarness();
    old.f.renderEntry({ role: 'user', ts: 't', content: JOB_TEXT, ...(archived ? { archived: true } : {}) }, 't');
    old.f.renderEntry({ role: 'user', ts: 't', content: HANDOFF_TEXT, ...(archived ? { archived: true } : {}) }, 't');
    const hub = historyHarness();
    hub.f.renderEntry({ role: 'user', ts: 't', content: HANDOFF_TEXT, origin: { kind: 'hand_off', from: 'maestro' }, ...(archived ? { archived: true } : {}) }, 't');
    if (!archived) {
      assert.deepStrictEqual(old.notes, [], 'history: an origin-less job line: no muted line');
      assert.strictEqual(old.box.children.filter(e => e.textContent === HANDOFF_TEXT).length, 1, 'history: an origin-less brief text: verbatim');
      assert.strictEqual(hub.box.children.filter(e => e.textContent === HANDOFF_TEXT).length, 0, 'history: a hub-origin brief is left out');
    } else {
      const ob = old.box.children.filter(e => !old.notes.includes(e.textContent));
      assert.ok(!ob[0].classList.contains('simple-auto') && ob[0].textContent === JOB_TEXT, 'archive: origin-less: verbatim');
      assert.ok(!ob[1].classList.contains('simple-auto-hide') && ob[1].textContent === HANDOFF_TEXT, 'archive: origin-less brief text: verbatim');
      const hb = hub.box.children.filter(e => !hub.notes.includes(e.textContent));
      assert.ok(hb[0].classList.contains('simple-auto-hide'), 'archive: a hub-origin brief is hidden');
    }
  }
  const { ctx } = simpleBox({ addNote: () => ({ classList: { add() {} } }), chatViewIsHubOrigin: V.chatViewIsHubOrigin });
  assert.strictEqual(ctx.simpleHubEntry({ role: 'user', content: HANDOFF_TEXT, by: 'person' }, ''), false);
  assert.strictEqual(ctx.simpleHubEntry({ role: 'user', content: HANDOFF_TEXT }, ''), false);
  assert.strictEqual(ctx.simpleHubEntry({ role: 'user', content: HANDOFF_TEXT, origin: { kind: 'hand_off', from: 'maestro' } }, ''), true);
});

// catchUpReattach cut out of mobile.js with stubs: what it draws above the re-attach bubble.
function reattachHarness({ simple = true, view = 'main', turn }) {
  const src = cut('async function catchUpReattach(ra) {', '// Live status line under a re-attached bubble');
  const drawn = [], calls = [];
  const before = [];
  const ra = { agent: 'forge', text: '', msgShown: false, bubble: { el: { before: (...n) => before.push(...n) } } };
  const reattaches = new Map([['forge', ra]]);
  const f = new Function('reattaches', 'fetchTurn', 'turnMatches', 'applyTurnNotify', 'bubbleLive', 'chatHistory', 'addNote', 'addUserBubble', 'savedImageUrls', 'setBubbleTime', 'msgTimeLabel', 'timeLabel', 'originLabel',
    'applyTurnFeed', 'reasoningSet', 'applyTurnProgress', 'chatOpenFor', 'showQuestion', 'pendingQuestionsByAgent', 'finishReattach', 'paintReattach', 'reattachLine', 'simpleOn', 'viewNow', 'chatViewAnswersPerson', 'simpleAutoProvenance',
    `${src}; return catchUpReattach;`)(
    reattaches, async () => ({ turn }), () => true, () => {}, () => true, [], (t) => { drawn.push(['note', t]); return { t }; }, (t, i, auto) => { drawn.push(['user', t, auto]); return { t }; }, () => [], () => {}, () => 't', () => 't', () => 'Task',
    () => calls.push('feed'), () => {}, () => calls.push('progress'), () => false, () => {}, new Map(), (r, text) => calls.push(['finish', text]), () => calls.push('paint'), () => 'line', () => simple, () => view, V.chatViewAnswersPerson,
    (o) => V.chatViewIsHubOrigin(o));
  return { run: () => f(ra), drawn, calls, before, ra };
}
const DELIVERY = { turnId: 'T9', startedAt: '2026-11-29T12:00:00Z', origin: { kind: 'task', label: 'held messages', answersPerson: true }, message: 'Messages for you arrived while your Maestro restarted. Answer them…' };
test('re-attach before any reply text: the restart-delivery prompt is never drawn (main view or Simple); its reply is still followed', async () => {
  for (const [simple, view] of [[true, 'main'], [false, 'main'], [true, 'all']]) {
    const h = reattachHarness({ simple, view, turn: DELIVERY });
    await h.run();
    assert.deepStrictEqual(h.drawn, [], `${simple}/${view}: no note, no user bubble`);
    assert.strictEqual(h.ra.msgShown, true, 'not tried again on the next catch-up');
    assert.deepStrictEqual(h.calls, ['feed', 'progress', 'paint'], 'the reply is still followed');
    const e = reattachHarness({ simple, view, turn: { ...DELIVERY, text: 'Here are your answers', ended: { ok: true } } });
    await e.run();
    assert.deepStrictEqual(e.drawn, []);
    assert.deepStrictEqual(e.calls.at(-1), ['finish', 'Here are your answers'], 'an ended turn finishes with its reply');
  }
  // the Agent work view (normal mode): drawn as before
  const all = reattachHarness({ simple: false, view: 'all', turn: DELIVERY });
  await all.run();
  assert.deepStrictEqual(all.drawn.map(d => d[0]), ['note', 'user']);
  // another hub turn's prompt: drawn as before (Simple matches it by its text); the person's own (by: 'person') never is
  const hub = reattachHarness({ turn: { ...DELIVERY, origin: { kind: 'hand_off', from: 'maestro' }, message: HANDOFF_TEXT } });
  await hub.run();
  assert.deepStrictEqual(hub.drawn[1], ['user', HANDOFF_TEXT, true]);
  const own = reattachHarness({ turn: { ...DELIVERY, origin: null, by: 'person', message: HANDOFF_TEXT } });
  await own.run();
  assert.deepStrictEqual(own.drawn[1], ['user', HANDOFF_TEXT, false]);
});
test('noteTurnOrigin: a turn answering the person\'s held messages is not a hub turn (no busy card, re-attached like theirs)', () => {
  const src = cut('const turnOrigins = {};', '// What the busy card says for this agent');
  const t = new Function('chatViewIsHubOrigin', 'chatViewAnswersPerson', `${src}; return { turnOrigins, noteTurnOrigin };`)(V.chatViewIsHubOrigin, V.chatViewAnswersPerson);
  t.noteTurnOrigin('forge', 'T9', DELIVERY.origin, DELIVERY.startedAt);
  assert.strictEqual(t.turnOrigins.forge.hub, false);
  t.noteTurnOrigin('forge', 'T10', { kind: 'task', label: 'held messages' }, DELIVERY.startedAt);
  assert.strictEqual(t.turnOrigins.forge.hub, true, 'without the mark: a hub turn as before');
  t.noteTurnOrigin('forge', 'T11', { kind: 'user' }, DELIVERY.startedAt);
  assert.strictEqual(t.turnOrigins.forge.hub, false);
});
test('the Agent work view in normal mode draws the restart-delivery prompt and its note as before; main view and Simple leave them out', () => {
  const HELD = { ...BRIEF, origin: DELIVERY.origin, message: DELIVERY.message };
  const all = turnHarness({ simple: false, view: 'all' });
  all.f.onTurnStart(HELD);
  assert.deepStrictEqual(all.userBubbles, [DELIVERY.message], 'the prompt, as before');
  assert.strictEqual(all.box.children.length, 3, 'the note, the prompt, the reply');
  assert.strictEqual(all.hubTurns.T1.card, null);
  for (const [simple, view] of [[false, 'main'], [true, 'main'], [true, 'all']]) {
    const r = turnHarness({ simple, view });
    r.f.onTurnStart(HELD);
    assert.deepStrictEqual(r.userBubbles, [], `${simple}/${view}`);
    assert.strictEqual(r.box.children.length, 1, 'only the reply');
  }
});

// ── Simple mode: a line of unknown source is the person's (history request flag and grouping) ──
const types = (items) => JSON.parse(JSON.stringify(items.map(i => i.type)));
function autoBlockBox(on) {
  const BEGIN = '// ── auto-turn helpers (begin) ──', END = '// ── auto-turn helpers (end) ──';
  const a = js.indexOf(BEGIN), b = js.indexOf(END);
  assert.ok(a >= 0 && b > a);
  const ctx = vm.createContext({ simpleOn: () => on.v });
  vm.runInContext(js.slice(a, b), ctx);
  return ctx;
}
test('phone: in Simple an entry with no origin.kind and no by is not a hub turn (autoGroupHistory); Advanced groups it as before', () => {
  const on = { v: true };
  const box = autoBlockBox(on);
  const typed = { ts: 't1', role: 'user', content: '[Job finished] Why did this job fail?' };
  const reply = { ts: 't2', role: 'assistant', content: 'The disk was full.' };
  const hub = { ts: 't0', role: 'user', content: 'Do the job', origin: { kind: 'job_notice' } };
  const S = () => ({ simple: on.v });   // the page passes the Simple state: the shared block never asks for it
  assert.deepStrictEqual(types(box.autoGroupHistory([typed, reply], 0, S())), ['entry', 'entry']);
  assert.deepStrictEqual(types(box.autoGroupHistory([hub, { ts: 't0b', role: 'assistant', content: 'x' }, typed, reply], 0, S())), ['card', 'entry', 'entry'], 'it ends the earlier card');
  assert.strictEqual(box.autoGroupHistory([{ ...typed, origin: { kind: 'job_notice' } }, reply], 0, S())[0].type, 'card', 'a verified origin is still a hub turn');
  assert.strictEqual(box.autoGroupHistory([{ ...typed, by: 'program' }, reply], 0, S())[0].type, 'card', 'a set `by` is not ambiguous');
  assert.strictEqual(box.autoGroupHistory([{ ...typed, content: 'plain words', tiger_team: true }, reply], 0, S())[0].type, 'card', 'a tiger-team line is not ambiguous');
  on.v = false;
  assert.deepStrictEqual(types(box.autoGroupHistory([typed, reply], 0, S())), ['card'], 'Advanced: the text-prefix fallback');
  assert.deepStrictEqual(types(box.autoGroupHistory([typed, reply])), ['card'], 'no options: Advanced');
  // identical to the lib copy's behaviour
  on.v = true;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(box.autoGroupHistory([typed, reply], 0, S()))), JSON.parse(JSON.stringify(A.autoGroupHistory([typed, reply], 0, { simple: true }))));
});
test('phone: a memory-tidy-looking line with no origin or by is not a tidy run in Simple', () => {
  const on = { v: true };
  const box = autoBlockBox(on);
  const typed = { ts: 't1', role: 'user', content: '[Context compression, from the hub] hello' };
  const reply = { ts: 't2', role: 'assistant', content: 'ok' };
  assert.strictEqual(box.autoTidyRun([typed, reply], 0, { simple: on.v }), null);
  on.v = false;
  assert.ok(box.autoTidyRun([typed, reply], 0, { simple: on.v }));
});

test('phone: all three main-view history requests pass simple in Simple only (the call text), and the URL carries simple=1', () => {
  const calls = js.match(/chatViewHistoryUrl\((?!agent, opts)[^\n]*\)/g) || [];
  assert.strictEqual(calls.length, 3, calls.join('\n'));
  for (const c of calls) assert.match(c, /simple: typeof simpleOn === 'function' && simpleOn\(\)/, c);
  for (const on of [true, false]) {
    const url = V.chatViewHistoryUrl('forge', { view: 'main', simple: on });
    assert.strictEqual(url.includes('simple=1'), on);
  }
  for (const m of js.matchAll(/\/api\/history\/\$\{encodeURIComponent\([^)]*\)\}[^`]*/g)) assert.ok(!/view=main/.test(m[0]), m[0]);
});

test('phone: in Simple an origin-less by:"program" line no hub prefix matches is a hub turn (autoGroupHistory, autoTidyRun); Advanced unchanged', () => {
  const on = { v: true };
  const box = autoBlockBox(on);
  const reply = { ts: 't2', role: 'assistant', content: 'Done.' };
  for (const text of ['Summarize the overnight batch', '[EXECUTOR wallet — automated, not the owner] Payment sent']) {
    const prog = { ts: 't1', role: 'user', content: text, by: 'program' };
    const S = { simple: true }, N = { simple: false };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(box.autoPageInfoOf(prog, S))), { kind: 'notice', from: null, label: 'Message from a program' });
    assert.strictEqual(box.autoPageInfoOf(prog, N), null);
    assert.ok(!types(box.autoGroupHistory([prog, reply], 0, S)).every(t => t === 'entry'), 'simple: a card or stack');
    assert.deepStrictEqual(types(box.autoGroupHistory([prog, reply], 0, N)), ['entry', 'entry']);
    for (const e of [{ ...prog, by: 'person' }, { ts: 't1', role: 'user', content: text }, { ...prog, interjection: { id: 'x' } }]) assert.strictEqual(box.autoPageInfoOf(e, S), null);
  }
  assert.strictEqual(box.autoTidyRun([{ ts: 't1', role: 'user', content: 'Summarize', by: 'program' }, reply], 0, { simple: true }), null);
});
