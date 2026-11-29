'use strict';
// Simple mode on the desktop page: the agents' own traffic (hand-off briefs, agents' notes, tool runs, raw reasoning) stays
// out of the chat. Simple reads the main view (the hub's filter, run lines, the busy card); a run line opens Tasks instead of
// unfolding the raw turns; the busy card and the re-attach line are plain words (no tool name, no JSON); the working box
// never shows the raw reasoning; the person's interjection is a plain bubble and another agent's is never shown.
// Normal (Advanced) mode is checked to be unchanged for the same inputs. Functions are cut out of app.js and run with stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const V = require('../lib/ui-chat-view.js');
const A = require('../lib/ui-auto-turns');
const T = require('../lib/ui-msg-time');
const hubSimple = require('../lib/ui-simple.js');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function extract(name) {
  let at = app.indexOf(`async function ${name}(`);
  if (at < 0) at = app.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} present`);
  let p = app.indexOf('(', at); let pd = 0;
  for (; p < app.length; p++) { if (app[p] === '(') pd++; else if (app[p] === ')' && --pd === 0) break; }
  let i = app.indexOf('{', p); let depth = 0;
  for (; i < app.length; i++) { if (app[i] === '{') depth++; else if (app[i] === '}' && --depth === 0) break; }
  return app.slice(at, i + 1);
}
const cut = (from, to) => { const a = app.indexOf(from); assert.ok(a >= 0, from); const b = app.indexOf(to, a + from.length); assert.ok(b > a, to); return app.slice(a, b); };
const storage = (v) => ({ v, getItem() { return this.v; }, setItem(k, x) { this.v = x; } });
const cssBlock = (() => { const a = html.indexOf('<style id="simple-mode-css">'); return html.slice(a, html.indexOf('</style>', a)); })();
const TOOL = 'mcp__agent-hub__spawn_workers';
const JSON_IN = '{"workers":[{"label":"part2 desktop page","brief":"You change the hub page"}]}';

// ── 1. Simple reads the main view ──
test('Simple reads the chat view as "main" (Advanced keeps the stored choice) and nothing is written', () => {
  const src = cut('      // Simple shows the main view: hub-started turns stay out of the chat', '      // The reasoning-level button follows the model');
  let on = true;
  const ctx = vm.createContext({ simpleOn: () => on, chatViewGet: V.chatViewGet });
  vm.runInContext(src, ctx);
  const st = { v: 'all', getItem() { return this.v; }, setItem() { throw new Error('written'); } };
  assert.strictEqual(ctx.chatViewGet(st), 'main', 'Simple: main, even when Agent work was chosen in Advanced');
  on = false;
  assert.strictEqual(ctx.chatViewGet(st), 'all', 'Advanced: the stored choice');
  assert.strictEqual(ctx.chatViewGet(storage(null)), 'main');
  // the Agent work toggle stays hidden in Simple; the busy card is no longer hidden there
  assert.match(cssBlock, /html\.mm-simple \.chat-view-btn,/);
  assert.ok(!/html\.mm-simple \.busy-card/.test(cssBlock), 'the busy card is not hidden in Simple');
  assert.match(cssBlock, /html\.mm-simple \.chat-busy-card \{[^}]*color: var\(--sm-muted\)/, 'a quiet plain line');
  assert.match(cssBlock, /html\.mm-simple \.run-body \{ display: none !important; \}/, 'a run line never unfolds in Simple');
});

// ── 2. the run line ──
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.parentNode = null; this.attrs = {}; this.className = ''; this._text = ''; this.hidden = false; this.handlers = {}; this.dataset = {}; this.title = ''; }
  get classList() { const s = this; return { contains: (c) => s.className.split(/\s+/).includes(c), add: (c) => { if (!s.classList.contains(c)) s.className = `${s.className} ${c}`.trim(); } }; }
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
  get previousElementSibling() { const c = this.parentNode && this.parentNode.children; return c ? c[c.indexOf(this) - 1] || null : null; }
  all(cls) { const out = []; const walk = (e) => { for (const c of e.children) { if (c.classList.contains(cls)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelectorAll(sel) { const m = /^:scope > \.(\S+)$/.exec(sel); if (m) return this.children.filter((c) => c.classList.contains(m[1])); return this.all(sel.replace(/^\./, '')); }
}
const RUN = { role: 'hidden_run', ts: '2026-11-24T08:09:00.000Z', last_ts: '2026-11-24T08:17:00.000Z', turns: 2, kinds: [{ kind: 'hand_off', from: 'maestro', n: 2 }], content: '' };
const TURNS = [
  { ts: '2026-11-24T08:09:00.000Z', role: 'user', content: '[Hand-off from agent "maestro" — started by the hub, NOT a message typed by the owner] "topic" (id ho-1). Brief: …', origin: { kind: 'hand_off', from: 'maestro' } },
  { ts: '2026-11-24T08:09:30.000Z', role: 'assistant', content: 'working on it' },
];
function runHarness(simple) {
  const src = [cut('function foldCardTime(', 'function foldFromLine('), cut('function foldFromLine(', '// A history card (draw:'),
    cut('function foldRenderHistoryCard(', '// The card\'s line once its reply left it'), cut('function foldRenderHistoryStack(', 'const hubTurns = {}'),
    cut('function soloRunTime(', '// "Load earlier": a button at the top')].join('\n');
  const panel = new El('div'); panel.className = 'messages';
  const fetched = []; const opened = { n: 0 }; const drawn = [];
  const chat = { id: 'c1', agent: 'scout', messages: [{ role: 'system' }] };
  chat.makeDraw = (list) => (i, o = {}) => { const m = new El('div'); m.className = `message ${list[i].role}`; m.textContent = list[i].content; ((o && o.into) || panel).appendChild(m); drawn.push(list[i].content); return `m${i}`; };
  const f = new Function('document', 'chats', 'fetch', 'chatViewRunText', 'chatViewRunParts', 'chatViewRunUrl', 'chatViewRunKey', 'chatViewRunOpenKey', 'chatViewRunKindOf', 'chatViewRunAdd', 'autoGroupHistory', 'autoCardKind', 'msgTimeLines', 'simpleOn', 'soloViewToggle', 'openTasksPanel', 'autoTidyRun', 'foldRenderHistoryTidy',
    `${src}; return { soloRunLine, soloRunLive, soloRunTime };`)(
    { createElement: (t) => new El(t), getElementById: () => panel }, { c1: chat },
    async (url) => { fetched.push(url); return { ok: true, json: async () => ({ history: TURNS }) }; },
    V.chatViewRunText, V.chatViewRunParts, V.chatViewRunUrl, V.chatViewRunKey, V.chatViewRunOpenKey, V.chatViewRunKindOf, V.chatViewRunAdd, A.autoGroupHistory, A.autoCardKind, T.msgTimeLines,
    () => simple, () => {}, () => { opened.n++; }, A.autoTidyRun || (() => null), () => {});
  return { f, panel, chat, fetched, opened, drawn };
}

test('a run line in Simple: the same words; pressing it opens Tasks and never fetches or draws the raw turns', async () => {
  const s = runHarness(true);
  const wrap = s.f.soloRunLine('c1', RUN, null);
  const line = wrap.children[0], body = wrap.children[1];
  const words = V.chatViewRunText(RUN, s.f.soloRunTime);
  assert.match(words, /^2 tasks? .*Maestro|^2 /, 'chatViewRunText words');
  assert.strictEqual(line.textContent, '›' + words, 'the same words as normal mode, with a "go to" chevron');
  assert.strictEqual(line.title, 'See this work in Tasks');
  assert.strictEqual(line.getAttribute('aria-label'), `${words}. See this work in Tasks`);
  assert.strictEqual(line.getAttribute('aria-expanded'), null, 'it does not expand in Simple');
  await line.click();
  assert.strictEqual(s.opened.n, 1, 'Tasks opened');
  assert.deepStrictEqual(s.fetched, [], 'no fetch of the raw turns');
  assert.strictEqual(body.children.length, 0, 'nothing drawn inline');
  assert.strictEqual(body.hidden, true);
  assert.deepStrictEqual(s.drawn, []);
  await line.click();
  assert.strictEqual(s.opened.n, 2, 'every press opens Tasks');
  // a live turn grows the line: still the Tasks button, the words follow
  s.f.soloRunLive(s.chat, { kind: 'hand_off', from: 'maestro' }, '2026-11-24T08:20:00.000Z', 't9');
  assert.strictEqual(s.panel.children.length, 1, 'the same line grew');
  assert.match(line.getAttribute('aria-label'), /^3 .*See this work in Tasks$/);
  assert.deepStrictEqual(s.fetched, []);
});

test('a run line in normal mode is unchanged: ▸, aria-expanded, a press fetches and unfolds the turns, Tasks not opened', async () => {
  const n = runHarness(false);
  const wrap = n.f.soloRunLine('c1', RUN, null);
  const line = wrap.children[0], body = wrap.children[1];
  assert.strictEqual(line.textContent, '▸' + V.chatViewRunText(RUN, n.f.soloRunTime));
  assert.strictEqual(line.title, V.chatViewRunText(RUN, n.f.soloRunTime));
  assert.strictEqual(line.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(line.getAttribute('aria-label'), null);
  await line.click();
  assert.strictEqual(n.fetched.length, 1);
  assert.strictEqual(n.opened.n, 0);
  assert.strictEqual(line.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(body.hidden, false);
  assert.ok(n.drawn.length > 0, 'the turns are drawn inline');
});

// ── 3. the busy card ──
function el(cls) {
  const e = { className: cls || '', children: [], textContent: '', attrs: {}, parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { if (c.parentNode) c.parentNode.children.splice(c.parentNode.children.indexOf(c), 1); c.parentNode = this; this.children.push(c); return c; },
    remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; },
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    querySelector(sel) { const c = sel.replace(':scope > .', ''); return this.children.find(x => x.className.split(' ').includes(c)) || null; },
    querySelectorAll(sel) { const c = sel.replace(':scope > .', ''); return this.children.filter(x => x.className.split(' ').includes(c)); } };
  return e;
}
const NOW = 10 * 3600 * 1000;
function busyPage(simple, { status, run, helper = false }) {
  const panel = el('messages');
  const agentStatus = Object.assign({}, status);
  if (helper) agentStatus['w-1'] = { busy: true, worker: true, parent: 'forge', label: 'RULES coder', busySince: new Date(NOW - 9 * 60000).toISOString() };
  const steps = { forge: { calls: [{ key: 't1|c1', item: { kind: 'tool', tool: TOOL, summary: JSON_IN, status: 'running' } }], done: [] } };
  const FakeDate = { now: () => NOW, parse: Date.parse };
  const body = `let busyCardTimer = null; const agentSteps = steps;\n${extract('simpleBusyLine')}\n${extract('agentDoingNow')}\n${extract('busyCardState')}\n${extract('busyCardRefresh')}\nreturn { busyCardRefresh };`;
  const api = new Function('steps', 'document', 'agentStatus', 'busyRun', 'localBusy', 'localStorage', 'chatViewGet', 'chatViewBusyText', 'chatViewElapsed', 'autoScroll', 'setInterval', 'clearInterval', 'Date', 'agentDisplayName', 'busyOriginFetch', 'headerBusyPaint', 'chatViewWaiting', 'chatViewStep', 'chatViewStepsNewest', 'simpleOn', 'busyCardRefreshAll', 'bgPaintChat', body)(
    steps, { getElementById: () => panel, createElement: () => el() }, agentStatus, Object.assign({}, run), new Map(), storage(null), V.chatViewGet, V.chatViewBusyText, V.chatViewElapsed, () => {}, () => 1, () => {}, FakeDate,
    (n) => n.charAt(0).toUpperCase() + n.slice(1), () => {}, () => false, V.chatViewWaiting, V.chatViewStep, V.chatViewStepsNewest, () => simple, () => {}, () => {});
  const chat = { id: 'c1', agent: 'forge' };
  api.busyCardRefresh(chat);
  const card = panel.children.find(c => c.className === 'chat-busy-card');
  return card ? card.textContent : null;
}
const HANDOFF_RUN = { forge: { turnId: 't1', origin: { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: topic' }, since: NOW - 36 * 60000, own: false } };

test('the busy card in Simple: the words and how long, never the tool name or its JSON; normal mode unchanged', () => {
  const st = { forge: { busy: true, busySince: new Date(NOW - 36 * 60000).toISOString(), activity: 'hand-off' } };
  const simple = busyPage(true, { status: st, run: HANDOFF_RUN });
  assert.strictEqual(simple, 'Working on a task from Maestro · 36 min');
  const normal = busyPage(false, { status: st, run: HANDOFF_RUN });
  assert.ok(normal.startsWith('⏳ Working on a task from Maestro · 36 min · '), normal);
  assert.ok(normal.includes('helpers') || normal.includes('spawn') || normal.length > '⏳ Working on a task from Maestro · 36 min · '.length, 'normal mode keeps its step detail');
  assert.strictEqual(normal, `⏳ Working on a task from Maestro · 36 min · ${V.chatViewStep(HANDOFF_STEP)}`);
  // waiting on a helper: Simple keeps only those words
  const sw = busyPage(true, { status: st, run: HANDOFF_RUN, helper: true });
  assert.strictEqual(sw, 'Working on a task from Maestro · 36 min · waiting on 1 helper (RULES coder, 9 min)');
  const nw = busyPage(false, { status: st, run: HANDOFF_RUN, helper: true });
  assert.strictEqual(nw, '⏳ Working on a task from Maestro · 36 min · waiting on 1 helper (RULES coder, 9 min)');
  // the page opened mid-turn (no turn_start): the status feed's words
  const feed = busyPage(true, { status: { forge: { busy: true, busySince: new Date(NOW - 4 * 60000).toISOString(), activity: 'consulted by beacon' } }, run: {} });
  assert.strictEqual(feed, 'Answering a consultation from Beacon · 4 min');
  for (const t of [simple, sw, feed]) { assert.ok(!t.includes(TOOL) && !t.includes('{') && !t.includes('⏳'), t); }
});
const HANDOFF_STEP = { kind: 'tool', tool: TOOL, summary: JSON_IN, status: 'running' };

// ── 4. the re-attach line ──
function reattach(simple, { workerRunning = true } = {}) {
  const body = `${extract('simpleBusyLine')}\n${extract('turnStatusText')}\n${extract('reattachLine')}\nreturn reattachLine;`;
  const agentStatus = { forge: { busy: true, busySince: new Date(NOW - 36 * 60000).toISOString(), activity: 'replying to you' } };
  const fn = new Function('agentStatus', 'busyRun', 'chatViewBusyText', 'chatViewWaiting', 'chatViewElapsed', 'chatViewActivityWord', 'agentDisplayName', 'elapsedLabel', 'workerRunOf', 'simpleOn', 'Date', body)(
    agentStatus, {}, V.chatViewBusyText, V.chatViewWaiting, V.chatViewElapsed, V.chatViewActivityWord, (n) => n.charAt(0).toUpperCase() + n.slice(1),
    () => '36m', () => ({ run: { status: workerRunning ? 'running' : 'done' } }), () => simple, { now: () => NOW, parse: Date.parse });
  const ra = { since: new Date(NOW - 36 * 60000).toISOString(), startedAt: NOW - 1000, items: new Map([['a1', { tool: TOOL, input: JSON_IN, done: false }]]), workers: new Set(['w1']) };
  return fn({ agent: 'forge', display: 'Forge' }, ra);
}
test('the re-attach line in Simple: plain words and how long, never turnStatusText (tool name, JSON, workers); normal mode unchanged', () => {
  const s = reattach(true);
  assert.strictEqual(s, 'Replying to your message · 36 min');
  assert.ok(!s.includes(TOOL) && !s.includes('{') && !s.includes('worker'));
  const n = reattach(false);
  assert.strictEqual(n, `⏳ Forge: running ${TOOL}: ${JSON_IN.slice(0, 60)} · 1 worker working on the server (36m). This window will show the reply when it lands.`);
});

// ── 5. the working box ──
function boxWorld(now) {
  const els = {};
  const room = { id: 'messages-c1', kids: [], parentNode: null };
  room.appendChild = (n) => { n.parentNode = room; room.kids.push(n); };
  room.insertBefore = (n, ref) => { n.parentNode = room; const i = room.kids.indexOf(ref); room.kids.splice(i < 0 ? room.kids.length : i, 0, n); };
  room.querySelector = () => room.kids.find((k) => k.className === 'simple-think') || null;
  room.querySelectorAll = () => room.kids.filter((k) => k.className === 'simple-think');
  Object.defineProperty(room, 'lastElementChild', { get: () => room.kids[room.kids.length - 1] || null });
  els['messages-c1'] = room;
  const doc = {
    getElementById: (id) => els[id] || null,
    createElement: () => {
      const box = { className: '', classList: { contains: () => false }, parentNode: null, html: '', parts: { '.st-body': { textContent: '' }, '.st-consult': { textContent: '' }, '.st-word': { textContent: 'Working…' } } };
      Object.defineProperty(box, 'innerHTML', { set(v) { box.html = v; }, get() { return box.html; } });
      box.querySelector = (sel) => box.parts[sel];
      box.remove = () => { if (box.parentNode) { const k = box.parentNode.kids; k.splice(k.indexOf(box), 1); box.parentNode = null; } };
      return box;
    },
  };
  const host = { id: 'msg-1', classList: { contains: () => false }, closest: () => room, parentElement: room, parentNode: null };
  room.appendChild(host); els['msg-1'] = host;
  const clock = { t: now };
  const ctx = vm.createContext({ window: { hubSimple }, document: doc, simpleOn: () => true, chats: { c1: { reattach: { since: new Date(now - 36 * 60000).toISOString() } } }, chatViewElapsed: V.chatViewElapsed, Date: { now: () => clock.t, parse: Date.parse } });
  const boxSrc = cut('    // The working box:', '    // The reasoning level in the composer');
  vm.runInContext(boxSrc + '\nthis.__api = { simpleThinkPaint, simpleConsultNote, simpleWorkingText, simpleThinkTick };', ctx);
  const box = () => room.kids.find((k) => k.className === 'simple-think') || null;
  return { api: ctx.__api, box, clock };
}
test('the working box in Simple: "Working…" with how long, never the raw reasoning; the consult line stays', () => {
  const w = boxWorld(NOW);
  const reasoning = 'Let me look at the hand-off brief from maestro.\nThe tool spawn_workers needs {"workers":[…]}';
  w.api.simpleThinkPaint('msg-1', { live: true, text: reasoning });
  const b = w.box();
  assert.ok(b, 'the box is up while the turn works');
  assert.ok(!b.html.includes('Thinking'), 'its head never says Thinking');
  assert.match(b.html, /<span class="st-word">Working…<\/span>/);
  assert.strictEqual(b.parts['.st-body'].textContent, '', 'no raw reasoning text');
  assert.strictEqual(b.parts['.st-word'].textContent, 'Working… 36 min', 'how long (a followed turn: its own start)');
  for (const p of Object.values(b.parts)) assert.ok(!p.textContent.includes('hand-off brief') && !p.textContent.includes('spawn_workers'));
  w.api.simpleConsultNote('c1', { type: 'worker_started', worker_id: 'w1', agent_type: 'temporal' });
  assert.strictEqual(b.parts['.st-consult'].textContent, 'Asking a helper…', 'the plain consult line stays');
  w.clock.t += 60000; w.api.simpleThinkTick();
  assert.strictEqual(b.parts['.st-word'].textContent, 'Working… 37 min', 'the minute tick moves it');
  assert.strictEqual(w.api.simpleWorkingText(NOW, NOW + 59000), 'Working…', 'under a minute: no time');
  assert.strictEqual(w.api.simpleWorkingText(NOW, NOW + 65 * 60000), 'Working… 1 h 5 min');
  assert.strictEqual(w.api.simpleWorkingText(undefined, NOW), 'Working…');
});

// ── 6. interjections ──
let ijFn = null;
const fromAgent = (x) => {   // cut out on first use (a missing helper fails only the tests that need it)
  if (!ijFn) { const c = vm.createContext({}); vm.runInContext(`${extract('simpleIjFromAgent')}\nthis.f = simpleIjFromAgent;`, c); ijFn = c.f; }
  return ijFn(x);
};
const NOTE = '[Note from agent "maestro" on hand-off ho-1 — not a message from the owner] please also check X';
test('simpleIjFromAgent: the source when the hub sends it, else the old text forms', () => {
  assert.strictEqual(fromAgent({ role: 'user', content: 'hi', interjection: { id: 'i1', transport: 'sdk', source: 'agent', from: 'maestro' } }), true);
  assert.strictEqual(fromAgent({ role: 'user', content: NOTE, interjection: { id: 'i1', source: 'person' } }), false, 'the source wins');
  assert.strictEqual(fromAgent({ role: 'user', content: `[OPERATOR INTERJECTION]: ${NOTE}`, interjection: { id: 'i1' } }), true, 'old entry, operator prefix');
  assert.strictEqual(fromAgent({ role: 'user', content: NOTE, interjection: { id: 'i1' } }), true, 'old entry, bare');
  assert.strictEqual(fromAgent({ role: 'user', content: 'stop and check the logs', interjection: { id: 'i1' } }), false);
  assert.strictEqual(fromAgent({ kind: 'interjection', message: 'x', source: 'agent', from: 'maestro' }), true, 'a live item');
  assert.strictEqual(fromAgent({ kind: 'interjection', message: NOTE }), true, 'a live item from an older hub');
  assert.strictEqual(fromAgent({ text: 'hurry', emergency: false }), false, 'the page\'s own ij: the person\'s');
  assert.strictEqual(fromAgent({ text: 'hurry', source: 'agent' }), true);
  assert.strictEqual(fromAgent(null), false);
});

// the history draw (makeDraw), run with stubs
function drawHistory(simple, history) {
  const src = cut('const makeDraw = (history, times, pushDefault) =>', 'const draw = makeDraw(history, times, true)');
  const bubbles = []; const notices = [];
  const chats = { c1: { messages: [] } };
  const ijHelpers = cut('    function interjectionView(entry) {', '    // ── interjection helpers (end) ──');
  const fn = new Function('chatId', 'chats', 'view', 'appendMessage', 'appendSystemNotice', 'hubTurnNotice', 'heldInterjectionNotice', 'interjectionBubbleText', 'soloRunLine', 'autoOwnOrigin', 'simpleOn', 'simpleIjFromAgent', 'document', 'setMessageTime', 'attachFileCards', 'imageGalleryHtml', 'savedImageUrls',
    `${ijHelpers}\n${src}\nreturn makeDraw;`)(
    'c1', chats, 'main', (id, role, text) => { bubbles.push({ role, text }); return `m${bubbles.length}`; }, (id, t) => notices.push(t), () => 'notice', () => 'held notice',
    (v) => `${v.emergency ? '🚨 [Emergency interjection]' : '⚡ [Interjection]'} ${v.text}`, () => null, () => false, () => simple, fromAgent,
    { getElementById: () => ({ classList: { add() {} }, insertAdjacentHTML() {} }) }, () => {}, () => {}, () => '', () => []);
  const draw = fn(history, history.map(() => ''), true);
  for (let i = 0; i < history.length; i++) draw(i);
  return { bubbles, messages: chats.c1.messages };
}
const HIST = [
  { ts: 't1', role: 'user', content: 'Can you look at the report?' },
  { ts: 't2', role: 'user', content: '[OPERATOR INTERJECTION]: and the summary too', interjection: { id: 'i1', transport: 'sdk', source: 'person' } },
  { ts: 't3', role: 'user', content: 'not now', interjection: { id: 'i2', transport: 'sdk', source: 'agent', from: 'maestro' } },
  { ts: 't4', role: 'user', content: `[OPERATOR INTERJECTION]: ${NOTE}`, interjection: { id: 'i3', transport: 'sdk' } },
  { ts: 't5', role: 'assistant', content: 'Done.' },
];
test('history in Simple: the person\'s interjection is a plain bubble; another agent\'s (source or old text) is not drawn', () => {
  const s = drawHistory(true, HIST);
  assert.deepStrictEqual(s.bubbles.map(b => b.text), ['Can you look at the report?', 'and the summary too', 'Done.']);
  assert.strictEqual(s.messages.length, 5, 'chat.messages still holds every entry, as before');
});
test('history in normal mode is unchanged: every interjection drawn with its marker', () => {
  const n = drawHistory(false, HIST);
  assert.deepStrictEqual(n.bubbles.map(b => b.text), ['Can you look at the report?', '⚡ [Interjection] and the summary too', '⚡ [Interjection] not now', `⚡ [Interjection] ${NOTE}`, 'Done.']);
});

// the live steps (renderSteps), run with stubs
function renderLive(simple, ijs) {
  let out = '';
  const body = `${extract('renderSteps')}\nreturn renderSteps;`;
  const fn = new Function('document', 'formatContent', 'esc', 'imageGalleryHtml', 'interjectionBubbleText', 'setMessageHtml', 'paintToolPanel', 'decorateMessage', 'liveActivity', 'renderLiveActivity', 'tokenUsageState', 'tokenEstimate', 'renderTokenUsage', 'autoScroll', 'simpleOn', 'simpleIjFromAgent', body)(
    { getElementById: () => ({ querySelector: () => null, parentElement: null }) }, (s) => s, (s) => String(s), () => '',
    (v) => `${v.emergency ? '🚨 [Emergency interjection]' : '⚡ [Interjection]'} ${v.text}`, (el, h) => { out = h; }, () => {}, () => {}, new Map(), () => {}, new Map(), new Map(), () => {}, () => {}, () => simple, fromAgent);
  fn('msg-1', [{ text: 'Part one. ', tools: [], ijs }, { text: 'Part two.', tools: [] }], [], [], true);
  return out;
}
const LIVE_IJS = [{ text: 'hurry', emergency: false, images: [] }, { text: 'check X', emergency: false, images: [], source: 'agent', from: 'maestro' }, { text: NOTE, emergency: false, images: [] }];
test('live steps in Simple: the person\'s interjection is just their words; another agent\'s is not drawn; normal mode unchanged', () => {
  const s = renderLive(true, LIVE_IJS);
  assert.strictEqual((s.match(/class="step-interjection"/g) || []).length, 1);
  assert.match(s, /border-radius:4px">hurry</);
  assert.ok(!s.includes('[Interjection]') && !s.includes('check X') && !s.includes('Note from agent'));
  const n = renderLive(false, LIVE_IJS);
  assert.strictEqual((n.match(/class="step-interjection"/g) || []).length, 3);
  assert.ok(n.includes('⚡ [Interjection] hurry') && n.includes('⚡ [Interjection] check X') && n.includes(`⚡ [Interjection] ${NOTE}`));
  // the live item keeps the hub's source and sender
  assert.match(extract('turnActivityApply'), /images: savedImageUrls\(item\.images\), source: item\.source, from: item\.from \}/);
});
test('the person\'s own interjection as sent (typed or by voice): a plain bubble in Simple, the marker otherwise', () => {
  assert.ok(app.includes("appendMessageWithImages(chatId, 'user', (typeof simpleOn === 'function' && simpleOn() ? content : `⚡ [Interjection] ${content}`).trim(), imagesToSend)"));
  assert.ok(app.includes("appendMessage(chatId, 'user', typeof simpleOn === 'function' && simpleOn() ? text : `⚡ [Interjection] ${text}`)"));
  assert.match(extract('compactionDrawHeld'), /if \(id && typeof simpleOn === 'function' && simpleOn\(\) && simpleIjFromAgent\(m\)\) continue;/, 'a held agent note is not drawn in Simple either');
});

// ── 7. autoNote fallbacks (shared with the phone) ──
test('autoNote: hand-off briefs and agents\' notes are hidden, hand-off reports and queued replies read "Update"; the six stay', () => {
  const hide = { label: null, hide: true };
  assert.deepStrictEqual(hubSimple.autoNote('[Hand-off from agent "maestro" — started by the hub, NOT a message typed by the owner] "t" (id ho-1). Brief: x'), hide);
  for (const w of ['finished', 'interrupted', 'ended', 'failed']) assert.deepStrictEqual(hubSimple.autoNote(`[Hand-off ${w}: "t" (id ho-1)] report`), { label: 'Update' }, w);
  assert.deepStrictEqual(hubSimple.autoNote('[Queued consultation reply from agent "beacon"] answer'), { label: 'Update' });
  assert.deepStrictEqual(hubSimple.autoNote(`[OPERATOR INTERJECTION]: ${NOTE}`), hide);
  assert.deepStrictEqual(hubSimple.autoNote(`⚡ [Interjection] ${NOTE}`), hide);
  assert.deepStrictEqual(hubSimple.autoNote(NOTE), hide);
  assert.strictEqual(hubSimple.autoNote('⚡ [Interjection] please hurry'), null, 'the person\'s own interjection is not a note');
  assert.strictEqual(hubSimple.autoNote('Tell me about the hand-off from agent maestro'), null);
  assert.deepStrictEqual(hubSimple.autoNote('[Scheduled task "x"] do it'), { label: 'Reminder' });
  assert.deepStrictEqual(hubSimple.autoNote('[Consultation from agent "a"] hi'), { label: 'Update' });
});
