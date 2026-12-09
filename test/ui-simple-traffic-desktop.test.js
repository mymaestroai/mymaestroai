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
  querySelector(sel) { const m = /^:scope > \.(\S+)$/.exec(sel); return m ? this.children.find((c) => c.classList.contains(m[1])) || null : this.all(sel.replace(/^\./, ''))[0] || null; }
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
  const f = new Function('document', 'chats', 'fetch', 'chatViewRunText', 'chatViewRunParts', 'chatViewRunUrl', 'chatViewRunKey', 'chatViewRunOpenKey', 'chatViewRunKindOf', 'chatViewRunAdd', 'autoGroupHistory', 'autoCardKind', 'msgTimeLines', 'simpleOn', 'soloViewToggle', 'openTasksPanel', 'autoTidyRun', 'foldRenderHistoryTidy', 'chatViewTaskRunText', 'chatViewRunTarget', 'agentDisplayName',
    `${src}; return { soloRunLine, soloRunLive, soloRunTime };`)(
    { createElement: (t) => new El(t), getElementById: () => panel }, { c1: chat },
    async (url) => { fetched.push(url); return { ok: true, json: async () => ({ history: TURNS }) }; },
    V.chatViewRunText, V.chatViewRunParts, V.chatViewRunUrl, V.chatViewRunKey, V.chatViewRunOpenKey, V.chatViewRunKindOf, V.chatViewRunAdd, A.autoGroupHistory, A.autoCardKind, T.msgTimeLines,
    () => simple, () => {}, () => { opened.n++; }, A.autoTidyRun || (() => null), () => {}, V.chatViewTaskRunText, V.chatViewRunTarget, (n) => n);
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
  const body = `let busyCardTimer = null; const agentSteps = steps;\n${extract('simpleBusyLine')}\n${extract('simpleTaskIdOf')}\n${extract('simpleBusyCardFill')}\n${extract('simpleStopButton')}\n${extract('simpleStopSync')}\n${extract('agentDoingNow')}\n${extract('busyCardState')}\n${extract('busyCardRefresh')}\nreturn { busyCardRefresh };`;
  const api = new Function('steps', 'document', 'agentStatus', 'busyRun', 'localBusy', 'localStorage', 'chatViewGet', 'chatViewBusyText', 'chatViewElapsed', 'autoScroll', 'setInterval', 'clearInterval', 'Date', 'agentDisplayName', 'busyOriginFetch', 'headerBusyPaint', 'chatViewWaiting', 'chatViewStep', 'chatViewStepsNewest', 'simpleOn', 'busyCardRefreshAll', 'bgPaintChat', 'chatViewTaskBusyText', 'openTasksPanel', 'simpleStopPress', body)(
    steps, { getElementById: (id) => (String(id).startsWith('messages-') ? panel : null), createElement: (t) => new El(t) }, agentStatus, Object.assign({}, run), new Map(), storage(null), V.chatViewGet, V.chatViewBusyText, V.chatViewElapsed, () => {}, () => 1, () => {}, FakeDate,
    (n) => n.charAt(0).toUpperCase() + n.slice(1), () => {}, () => false, V.chatViewWaiting, V.chatViewStep, V.chatViewStepsNewest, () => simple, () => {}, () => {}, V.chatViewTaskBusyText, () => {}, () => {});
  const chat = { id: 'c1', agent: 'forge' };
  api.busyCardRefresh(chat);
  const card = panel.children.find(c => c.className.split(' ').includes('chat-busy-card'));
  if (!card) return null;
  const words = card.querySelector(':scope > .simple-busy-words');
  return simple && words ? words.textContent : card.textContent;   // Simple: the words, then a Stop button at the end of the line
}
const HANDOFF_RUN = { forge: { turnId: 't1', origin: { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: topic' }, since: NOW - 36 * 60000, own: false } };

test('the busy card in Simple: the words and how long, never the tool name or its JSON; normal mode unchanged', () => {
  const st = { forge: { busy: true, busySince: new Date(NOW - 36 * 60000).toISOString(), activity: 'hand-off' } };
  const simple = busyPage(true, { status: st, run: HANDOFF_RUN });
  // changed: Simple's line joins a number and its unit with a no-break space ('36\xa0min') so the line never wraps between them
  assert.strictEqual(simple, 'Working on “topic” for Maestro · 36\xa0min', 'Simple names the task');
  const normal = busyPage(false, { status: st, run: HANDOFF_RUN });
  assert.ok(normal.startsWith('⏳ Working on a task from Maestro · 36 min · '), normal);
  assert.ok(normal.includes('helpers') || normal.includes('spawn') || normal.length > '⏳ Working on a task from Maestro · 36 min · '.length, 'normal mode keeps its step detail');
  assert.strictEqual(normal, `⏳ Working on a task from Maestro · 36 min · ${V.chatViewStep(HANDOFF_STEP)}`);
  // waiting on a helper: Simple keeps only those words
  const sw = busyPage(true, { status: st, run: HANDOFF_RUN, helper: true });
  assert.strictEqual(sw, 'Working on “topic” for Maestro · 36\xa0min · waiting on 1 helper (RULES coder, 9 min)');   // changed: no-break space in the line's own time
  const nw = busyPage(false, { status: st, run: HANDOFF_RUN, helper: true });
  assert.strictEqual(nw, '⏳ Working on a task from Maestro · 36 min · waiting on 1 helper (RULES coder, 9 min)');
  // the page opened mid-turn (no turn_start): the status feed's words
  const feed = busyPage(true, { status: { forge: { busy: true, busySince: new Date(NOW - 4 * 60000).toISOString(), activity: 'consulted by beacon' } }, run: {} });
  assert.strictEqual(feed, 'Answering a consultation from Beacon · 4\xa0min');   // changed: no-break space in the line's own time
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
  assert.strictEqual(s, 'Replying to your message · 36\xa0min');   // changed: no-break space in the line's own time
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
  const timers = { set: 0, cleared: 0 };
  const ctx = vm.createContext({ window: { hubSimple }, document: doc, simpleOn: () => true, simpleStopSync: () => {}, simpleStopButton: () => ({}), chats: { c1: { reattach: { since: new Date(now - 36 * 60000).toISOString() } } }, chatViewElapsed: V.chatViewElapsed, Date: { now: () => clock.t, parse: Date.parse },
    setInterval: () => { timers.set++; return 7; }, clearInterval: () => { timers.cleared++; } });
  const boxSrc = cut('    // The working box:', '    // The reasoning level in the composer');
  vm.runInContext(boxSrc + '\nthis.__api = { simpleThinkPaint, simpleConsultNote, simpleWorkingText, simpleThinkTick, simpleLines };', ctx);
  const box = () => room.kids.find((k) => k.className === 'simple-think') || null;
  return { api: ctx.__api, box, clock, els, room, timers };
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
  assert.strictEqual(b.parts['.st-word'].textContent, 'Working… 36\xa0min', 'how long (a followed turn: its own start; a no-break space joins the number and its unit)');
  for (const p of Object.values(b.parts)) assert.ok(!p.textContent.includes('hand-off brief') && !p.textContent.includes('spawn_workers'));
  w.api.simpleConsultNote('c1', { type: 'worker_started', worker_id: 'w1', agent_type: 'temporal' });
  assert.strictEqual(b.parts['.st-consult'].textContent, 'Asking a helper…', 'the plain consult line stays');
  w.clock.t += 60000; w.api.simpleThinkTick();
  assert.strictEqual(b.parts['.st-word'].textContent, 'Working… 37\xa0min', 'the minute tick moves it');
  assert.strictEqual(w.api.simpleWorkingText(NOW, NOW + 59000), 'Working…', 'under a minute: no time');
  assert.strictEqual(w.api.simpleWorkingText(NOW, NOW + 65 * 60000), 'Working… 1\xa0h\xa05\xa0min');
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
  // changed (trusted notes only): source 'agent' hides only with a sender (a hand-off note); without one it is an API token (the person's script)
  assert.strictEqual(fromAgent({ text: 'hurry', source: 'agent' }), false, 'an API token\'s interjection: shown');
  assert.strictEqual(fromAgent({ text: 'hurry', source: 'agent', from: 'maestro' }), true);
  assert.strictEqual(fromAgent({ role: 'user', content: NOTE, interjection: { id: 'i1', source: 'agent' } }), false, 'no sender: shown, whatever the text');
  assert.strictEqual(fromAgent(null), false);
});

// the history draw (makeDraw), run with stubs
function drawHistory(simple, history) {
  const src = cut('const makeDraw = (history, times, pushDefault) =>', 'const draw = makeDraw(history, times, true)');
  const bubbles = []; const notices = [];
  const chats = { c1: { messages: [] } };
  const ijHelpers = cut('    function interjectionView(entry) {', '    // ── interjection helpers (end) ──');
  const fn = new Function('chatId', 'chats', 'view', 'appendMessage', 'appendSystemNotice', 'hubTurnNotice', 'heldInterjectionNotice', 'interjectionBubbleText', 'soloRunLine', 'autoOwnOrigin', 'simpleOn', 'simpleIjFromAgent', 'document', 'setMessageTime', 'attachFileCards', 'imageGalleryHtml', 'savedImageUrls', 'chatViewIsHubOrigin',
    `${ijHelpers}\n${src}\nreturn makeDraw;`)(
    'c1', chats, 'main', (id, role, text) => { bubbles.push({ role, text }); return `m${bubbles.length}`; }, (id, t) => notices.push(t), () => 'notice', () => 'held notice',
    (v) => `${v.emergency ? '🚨 [Emergency interjection]' : '⚡ [Interjection]'} ${v.text}`, () => null, () => false, () => simple, fromAgent,
    { getElementById: () => ({ classList: { add() {} }, insertAdjacentHTML() {}, setAttribute() {} }) }, () => {}, () => {}, () => '', () => [], V.chatViewIsHubOrigin);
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

// ── 8. review r1: the person's own message is never hidden by its text; trusted agent notes only; answersPerson; tick; tooltip ──
const PERSON_NOTE = '[Note from agent "x" — pasted by the person] this is what the other agent said';
function userEl(text, attrs = {}) {
  const cls = new Set(['message', 'user']);
  return { textContent: text, dataset: {}, attrs: { ...attrs }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }, setAttribute(k, v) { this.attrs[k] = String(v); },
    classList: { add: (c) => cls.add(c), contains: (c) => cls.has(c), toggle() {} }, cls };
}
// simpleScan over the given user bubbles (the stand-in ignores the :not() parts of the selector: the loop's own check is tested)
function scan(els) {
  const sels = [];
  const panels = { querySelectorAll: (sel) => { sels.push(sel); return sel.startsWith('.message.user') ? els.filter(e => !e.dataset.sn) : []; }, querySelector: () => null };
  const ctx = vm.createContext({ simpleOn: () => true, simpleAgentsSync() {}, simpleTopSync() {}, window: { hubSimple }, document: { getElementById: (id) => (id === 'chat-panels' ? panels : null) }, chats: {} });
  vm.runInContext(`${extract('simpleNoteState')}\n${extract('simpleScan')}\nthis.scan = simpleScan;`, ctx);
  ctx.scan();
  return sels;
}
const hidden = (e) => e.cls.has('simple-auto-hide') || e.cls.has('simple-auto');
// changed (r3): prefix matching only for a bubble drawn as the hub's (data-hub); an unmarked bubble (no origin) is shown verbatim
test('simpleScan: only a bubble drawn as the hub\'s (data-hub) is hidden or relabeled; the person\'s own (data-own) and an unmarked one never are', () => {
  const own = userEl(PERSON_NOTE, { 'data-own': '1' });
  const ownHandoff = userEl('[Hand-off from agent "maestro"] pasted text', { 'data-own': '1' });
  const hub = userEl(PERSON_NOTE, { 'data-hub': '1' });
  const sched = userEl('[Scheduled task "x"] do it', { 'data-hub': '1' });
  const plain = userEl('[Hand-off from agent "maestro"] pasted text');   // no origin (old data): verbatim
  const both = userEl(PERSON_NOTE, { 'data-own': '1', 'data-hub': '1' });
  const sels = scan([own, ownHandoff, hub, sched, plain, both]);
  assert.ok(!hidden(own) && !hidden(ownHandoff) && !hidden(both), 'the person\'s own: shown as their bubble');
  assert.ok(!hidden(plain) && plain.textContent === '[Hand-off from agent "maestro"] pasted text', 'an unmarked (origin-less) line: verbatim');
  assert.ok(hub.cls.has('simple-auto-hide'), 'a hub line with that text: hidden');
  assert.ok(sched.cls.has('simple-auto') && sched.attrs['data-note'] === 'Reminder');
  assert.match(sels[0], /\[data-hub="1"\]/, 'the selector takes only hub lines');
  assert.match(sels[0], /:not\(\[data-own\]\)/, 'and leaves the person\'s own out');
});

// the history draw, with a document that keeps each bubble (data-own is stamped on it), then simpleScan over the result
function drawOwn(history, simple = true) {
  const src = cut('const makeDraw = (history, times, pushDefault) =>', 'const draw = makeDraw(history, times, true)');
  const ijHelpers = cut('    function interjectionView(entry) {', '    // ── interjection helpers (end) ──');
  const els = {}; const order = [];
  const fn = new Function('chatId', 'chats', 'view', 'appendMessage', 'appendSystemNotice', 'hubTurnNotice', 'heldInterjectionNotice', 'interjectionBubbleText', 'soloRunLine', 'autoOwnOrigin', 'simpleOn', 'simpleIjFromAgent', 'document', 'setMessageTime', 'attachFileCards', 'imageGalleryHtml', 'savedImageUrls', 'chatViewIsHubOrigin',
    `${ijHelpers}\n${src}\nreturn makeDraw;`)(
    'c1', { c1: { messages: [] } }, 'main', (id, role, text) => { const k = `m${order.length + 1}`; els[k] = userEl(text); els[k].role = role; order.push(els[k]); return k; }, () => {}, () => 'notice', () => 'held notice',
    (v) => `⚡ [Interjection] ${v.text}`, () => null, () => false, () => simple, fromAgent,
    { getElementById: (id) => els[id] || null }, () => {}, () => {}, () => '', () => [], V.chatViewIsHubOrigin);
  const draw = fn(history, history.map(() => ''), true);
  for (let i = 0; i < history.length; i++) draw(i);
  return order.filter(e => e.role === 'user');
}
// changed (r3): an origin-less entry (t6) is no longer matched by its text: shown verbatim
test('history: the person\'s message (origin user/comms, or an interjection the hub names) starting "[Note from agent" is their bubble; a hub-origin one is hidden; an origin-less one is verbatim', () => {
  const H = [
    { ts: 't1', role: 'user', content: PERSON_NOTE, origin: { kind: 'user' } },
    { ts: 't2', role: 'user', content: '[Hand-off from agent "maestro"] pasted', origin: { kind: 'comms' } },
    { ts: 't3', role: 'user', content: `[OPERATOR INTERJECTION]: ${PERSON_NOTE}`, interjection: { id: 'i1', transport: 'sdk', source: 'person' } },
    { ts: 't4', role: 'user', content: 'from my script', interjection: { id: 'i2', transport: 'api', source: 'agent' } },   // an API token: no sender
    { ts: 't5', role: 'user', content: PERSON_NOTE, origin: { kind: 'hand_off', from: 'maestro' } },
    { ts: 't6', role: 'user', content: PERSON_NOTE },   // archive / older data: no origin
  ];
  const els = drawOwn(H);
  assert.deepStrictEqual(els.map(e => e.attrs['data-own'] || ''), ['1', '1', '1', '1', '', ''], 'stamped on the person\'s own lines only');
  assert.deepStrictEqual(els.map(e => e.attrs['data-hub'] || ''), ['', '', '', '', '1', ''], 'data-hub only on the hub-origin line');
  scan(els);
  assert.deepStrictEqual(els.map(hidden), [false, false, false, false, true, false]);
  assert.strictEqual(els[5].textContent, PERSON_NOTE, 'the origin-less line: verbatim');
  assert.strictEqual(els[2].textContent, PERSON_NOTE, 'the interjection: just their words');
  assert.strictEqual(els[3].textContent, 'from my script', 'the API token\'s interjection is a plain bubble');
});
test('live: every bubble the person sends from this page is marked data-own (send, queue, answer, interjection, voice, another device)', () => {
  const stamped = app.split("?.setAttribute('data-own', '1')").length - 1;
  assert.ok(stamped >= 7, `stamped in each path (${stamped})`);
  assert.ok(app.includes("document.getElementById(appendMessageWithImages(chatId, 'user', content, pendingImages))?.setAttribute('data-own', '1');   // the person's own line: Simple's prefix matching never hides it"), 'sendSoloMessage');
  assert.ok(app.includes("document.getElementById(appendMessageWithImages(chatId, 'user', content, images))?.setAttribute('data-own', '1');"), 'qomQueueMessage');
  assert.match(extract('sendInterjection'), /document\.getElementById\(ijBubbleId\)\?\.setAttribute\('data-own', '1'\)/);
  // The bubble's id is kept (ijId) so a refused interjection's bubble can be removed when the words go out joined to an unfinished fragment instead.
  assert.match(extract('voiceCallInterject'), /const ijId = appendMessage\(chatId, 'user', [^\n]*\);\n\s*document\.getElementById\(ijId\)\?\.setAttribute\('data-own', '1'\)/);
  assert.match(extract('onHubTurnStart'), /if \(umId && ev\.origin && ev\.origin\.kind && !chatViewIsHubOrigin\(ev\.origin\)\) document\.getElementById\(umId\)\?\.setAttribute\('data-own', '1'\)/);
  for (const name of ['appendMessageWithImages']) assert.ok(!/data-own/.test(extract(name)), 'not in the shared helper: hub lines go through it too');
  // the live outgoing bubble (as stamped) with that text: shown
  const live = userEl(PERSON_NOTE, { 'data-own': '1' });
  scan([live]);
  assert.ok(!hidden(live));
});

// onHubTurnStart with stubs: what is drawn for a turn
async function hubStart(origin, { view = 'main', fold = false, simple = false, busyRun = {}, doc = null } = {}) {
  const bubbles = [], notices = [], cards = [], runs = [];
  const chat = { id: 'c1', agent: 'forge', messages: [], historyLoaded: Promise.resolve(), status: 'idle' };
  const ctx = vm.createContext({
    activeTurnStart() {}, openTurns: {}, busyRun, chatViewIsHubOrigin: V.chatViewIsHubOrigin, chatViewAnswersPerson: V.chatViewAnswersPerson, simpleOn: () => simple, hubTurns: {}, setAgentLive() {}, hubOriginLabel: () => 'Update',
    findSoloChat: () => chat, chats: { c1: chat }, foldSamePrompt: () => false, chatViewGet: () => view, localStorage: {}, foldAutoOn: () => fold,
    autoKindOfOrigin: A.autoKindOfOrigin, foldIsTidyOrigin: () => false, foldHideTidy() {}, autoInfoOf: () => ({ kind: 'task', label: 'Update' }),
    foldBuildCard: () => { const c = { wrap: { classList: { add: (x) => c.cls.push(x) } }, cls: [], body: {}, setLine() {} }; cards.push(c); return c; }, soloRunLive: (c, o, s, id) => runs.push(id), autoScroll() {},
    appendMessage: (cid, role, text) => { bubbles.push([role, text]); return `m${bubbles.length}`; }, setMessageTime() {}, msgTimeLabel: () => 't', appendSystemNotice: (cid, t) => notices.push(t), hubTurnNotice: () => '⚡ notice',
    hubTurnCards: {}, hubForOwnerPending: {}, hubMoveReplyOut() {}, busyCardKeepLast() {}, busyCardRefresh() {}, catchUpTurn() {}, setStatus() {}, markTabUnread() {},
    turnTrack: () => ({ items: new Map() }), turnActivityApply() {}, paintTurn() {}, imageGalleryHtml: () => '', savedImageUrls: () => [], autoOwnOrigin: A.autoOwnOrigin,
    document: doc || { getElementById: () => ({ setAttribute() {}, insertAdjacentHTML() {} }) }, window: {}, qomOwnsTurn: () => false,
  });
  vm.runInContext(`${extract('onHubTurnStart')}\nthis.f = onHubTurnStart;`, ctx);
  await ctx.f({ turnId: 'T9', agent: 'forge', origin, message: '[Delivery turn] the person wrote while the hub restarted: …', startedAt: '2026-11-29T12:00:00Z' });
  return { bubbles, notices, cards, runs, chat };
}
test('the turn that answers the person\'s held messages (answersPerson): drawn like their own turn\'s reply, no card, no run line, no prompt bubble; any view, fold on or off', async () => {
  const HELD = { kind: 'task', label: 'held messages', answersPerson: true };
  for (const [view, simple] of [['main', false], ['main', true], ['all', true]]) for (const fold of [false, true]) {
    const r = await hubStart(HELD, { view, fold, simple });
    assert.deepStrictEqual(r.bubbles, [['assistant', '…']], `${view}/${simple}/${fold}: only the reply, never the hub's prompt as the person's bubble`);
    assert.deepStrictEqual(r.cards, [], 'not in a card'); assert.deepStrictEqual(r.runs, [], 'not counted into a run line'); assert.deepStrictEqual(r.notices, [], 'no hub notice');
    assert.strictEqual(r.chat.messages[0].hidden, true, 'the prompt is kept out of the saved chat');
  }
  // the same origin without the marker: as before (a hidden card counted into the run line in the main view)
  const before = await hubStart({ kind: 'task', label: 'held messages' });
  assert.strictEqual(before.cards.length, 1); assert.deepStrictEqual(before.runs, ['T9']); assert.ok(before.cards[0].cls.includes('chat-view-hidden'));
  assert.strictEqual(before.bubbles[0][0], 'user', 'the prompt is drawn (inside the hidden card)');
  // the helper from lib/ui-chat-view.js when the page has it
  assert.match(extract('onHubTurnStart'), /typeof chatViewAnswersPerson === 'function' \? chatViewAnswersPerson\(ev\.origin\) : !!\(ev\.origin && ev\.origin\.answersPerson === true\)/);
});

test('working box tick: a chat whose panel is gone loses its entry (the timer stops); the tick never makes a box, only updates one', () => {
  const w = boxWorld(NOW);
  w.api.simpleThinkPaint('msg-1', { live: true, text: 'x' });
  assert.ok(w.box());
  // a redraw took the box away (the panel stays): the tick does not bring it back
  w.box().remove();
  w.clock.t += 60000; w.api.simpleThinkTick();
  assert.strictEqual(w.box(), null, 'no box made on a tick');
  assert.strictEqual(w.api.simpleLines.size, 1, 'the turn still counts');
  // the chat closed: its entry goes and the timer is cleared
  delete w.els['messages-c1'];
  w.api.simpleThinkTick();
  assert.strictEqual(w.api.simpleLines.size, 0);
  assert.ok(w.timers.cleared >= 1, 'the timer stops');
});

test('sidebar dot tooltip in Simple: whom it waits on, never the step (a tool and its input); Advanced unchanged', () => {
  const STEP = `running ${TOOL}: ${JSON_IN}`;
  const make = (simple, waiting) => {
    const c = { agentStatus: { forge: { busy: true } }, localBusy: new Map(), statusKnown: true, isHubAdmin: () => true, busyRun: {}, chatViewActivityWord: (a) => a || '', elapsedLabel: () => '5 min', bgCountOf: () => 0,
      AgentDot: { bgLine: () => '' }, simpleOn: () => simple, agentDoingNow: () => ({ words: 'Working on a task from Maestro', detail: waiting || STEP, waiting: waiting || '' }) };
    vm.runInNewContext(`${extract('agentStateWords')}\n${extract('agentLiveState')}\nthis.live = agentLiveState;`, c);
    return c.live('forge');
  };
  const s = make(true, '');
  assert.strictEqual(s.tip, 'Working on a task from Maestro · 5 min');
  assert.ok(!s.tip.includes(TOOL) && !s.line.includes(TOOL) && !s.tip.includes('{'));
  assert.strictEqual(make(true, 'waiting on 1 helper (part2, 3 min)').tip, 'Working on a task from Maestro · 5 min · waiting on 1 helper (part2, 3 min)');
  assert.strictEqual(make(false, '').tip, `Working on a task from Maestro · 5 min · ${STEP}`, 'Advanced: the step as before');
});

// ── 9. review r2: the hub's by:'person' mark; the restart delivery in the Agent work view; answersPerson counts as the person's own ──
const HANDOFF_TEXT = '[Hand-off from agent "maestro"] I pasted this brief to show you';
const JOB_TEXT = '[Job finished] what the job printed, pasted by me';
// changed (r3): old unmarked origin-less data (t3, t4) is shown verbatim too (in the main view the server already left hub
// prompts out by their text); only the hub-origin line (t5) is matched
test('history: an origin-less entry (marked by:"person" or old unmarked data) is shown verbatim, whatever it starts with; only a hub origin is matched', () => {
  const H = [
    { ts: 't1', role: 'user', content: HANDOFF_TEXT, by: 'person' },
    { ts: 't2', role: 'user', content: JOB_TEXT, by: 'person' },
    { ts: 't3', role: 'user', content: HANDOFF_TEXT },   // old data: no mark, no origin
    { ts: 't4', role: 'user', content: JOB_TEXT },
    { ts: 't5', role: 'user', content: HANDOFF_TEXT, origin: { kind: 'hand_off', from: 'maestro' } },
  ];
  const els = drawOwn(H);
  assert.deepStrictEqual(els.map(e => e.attrs['data-own'] || ''), ['1', '1', '', '', '']);
  assert.deepStrictEqual(els.map(e => e.attrs['data-hub'] || ''), ['', '', '', '', '1']);
  scan(els);
  assert.deepStrictEqual(els.map(hidden), [false, false, false, false, true]);
  assert.deepStrictEqual(els.slice(0, 4).map(e => e.textContent), [HANDOFF_TEXT, JOB_TEXT, HANDOFF_TEXT, JOB_TEXT], 'verbatim');
  assert.ok(els[4].cls.has('simple-auto-hide'));
});
test('onHubTurnStart: the hub\'s prompt drawn as a bubble is stamped data-hub (Simple may match it); a turn with no origin or the person\'s origin is not', async () => {
  assert.match(extract('onHubTurnStart'), /else if \(umId && chatViewIsHubOrigin\(ev\.origin\)\) document\.getElementById\(umId\)\?\.setAttribute\('data-hub', '1'\)/);
  const stamps = async (origin) => {
    const attrs = {};
    await hubStart(origin, { view: 'all', doc: { getElementById: () => ({ setAttribute: (k, v) => { attrs[k] = v; }, insertAdjacentHTML() {} }) } });
    return attrs;
  };
  const hub = await stamps({ kind: 'hand_off', from: 'maestro' });
  assert.strictEqual(hub['data-hub'], '1'); assert.ok(!('data-own' in hub));
  const none = await stamps(undefined);
  assert.ok(!('data-hub' in none) && !('data-own' in none), JSON.stringify(none));
  const own = await stamps({ kind: 'user' });
  assert.ok(!('data-hub' in own) && own['data-own'] === '1', JSON.stringify(own));
});
test('qomRestore: a waiting message redrawn after a reload is marked as the person\'s own', () => {
  const el = userEl(HANDOFF_TEXT);
  const panel = { lastElementChild: el };
  const ctx = vm.createContext({ findSoloChat: () => ({ id: 'c1' }), document: { getElementById: (id) => (id === 'messages-c1' ? panel : id === 'm1' ? el : null) },
    appendMessageWithImages: () => 'm1', setMessageTime() {}, msgTimeLabel: () => 't', qomName: (n) => n, qomHubTurn: () => null, agentStatus: {} });
  vm.runInContext(`${extract('qomRestore')}\nthis.f = qomRestore;`, ctx);
  const w = ctx.f({ agent: 'forge', message: HANDOFF_TEXT, ts: 1, client_id: 'q1', user: 'u' });
  assert.strictEqual(w.userEl, el);
  assert.strictEqual(el.attrs['data-own'], '1');
  scan([el]);
  assert.ok(!hidden(el));
});
async function heldDraw(entry) {
  const bubbles = [];
  const ijHelpers = cut('    function interjectionView(entry) {', '    // ── interjection helpers (end) ──');
  const chat = { id: 'c1', agent: 'forge', messages: [], compactionServerStart: NaN, compactionDone: null };
  const ctx = vm.createContext({ fetch: async () => ({ ok: true, json: async () => ({ history: [entry] }) }), AbortSignal: { timeout: () => null }, simpleOn: () => true, simpleIjFromAgent: fromAgent, chats: { c1: chat },
    appendSystemNotice: () => null, heldInterjectionNotice: () => 'held', appendMessage: (c, r, t) => { const e = userEl(t); e.classList.add = (x) => e.cls.add(x); bubbles.push(e); return 'b1'; },
    document: { getElementById: () => bubbles[bubbles.length - 1] || null }, setMessageTime() {}, msgTimeLabel: () => 't', Number, Date });
  vm.runInContext(`${ijHelpers}\n${extract('compactionDrawHeld')}\nthis.f = compactionDrawHeld;`, ctx);
  await ctx.f(chat);
  return bubbles;
}
test('held outside messages drawn live after a tidying: the person\'s own (by:"person" or source person) is marked; a program\'s message is not', async () => {
  const base = { role: 'user', ts: '2026-11-29T12:00:00Z', content: `[OPERATOR INTERJECTION]: ${HANDOFF_TEXT}` };
  const own = await heldDraw({ ...base, by: 'person', interjection: { id: 'h1', transport: 'after-compression' } });
  assert.strictEqual(own[0].attrs['data-own'], '1');
  const ownSrc = await heldDraw({ ...base, interjection: { id: 'h2', transport: 'after-compression', source: 'person' } });
  assert.strictEqual(ownSrc[0].attrs['data-own'], '1');
  const prog = await heldDraw({ ...base, interjection: { id: 'h3', transport: 'after-compression', source: 'agent' } });
  assert.strictEqual(prog[0].attrs['data-own'], undefined, 'a program\'s message stays unmarked');
  assert.ok(prog[0].cls.has('message-outside'));
});
test('the Agent work view in normal mode draws the restart-delivery prompt and its notice as before; answersPerson counts as the person\'s own turn (busyRun.own)', async () => {
  const HELD = { kind: 'task', label: 'held messages', answersPerson: true };
  const busyRun = {};
  const all = await hubStart(HELD, { view: 'all', busyRun });
  assert.deepStrictEqual(all.bubbles.map(b => b[0]), ['user', 'assistant'], 'the prompt and the reply');
  assert.deepStrictEqual(all.notices, ['⚡ notice'], 'its notice');
  assert.strictEqual(all.chat.messages[0].hidden, undefined, 'kept in the saved chat as before');
  assert.deepStrictEqual(all.cards, [], 'still no card');
  assert.strictEqual(busyRun.forge.own, true, 'an answersPerson turn is the person\'s own');
  const br2 = {};
  await hubStart({ kind: 'task', label: 'held messages' }, { busyRun: br2 });
  assert.strictEqual(br2.forge.own, false, 'without the mark: a hub turn');
  const br3 = {};
  await hubStart({ kind: 'user' }, { busyRun: br3 });
  assert.strictEqual(br3.forge.own, true);
  // the page opened mid-turn: the same rule when it asks the hub who started the turn
  assert.match(extract('busyOriginFetch'), /own: !chatViewIsHubOrigin\(t\.origin\) \|\| \(typeof chatViewAnswersPerson === 'function' && chatViewAnswersPerson\(t\.origin\)\)/);
});

// ── Simple mode: a line of unknown source is the person's (history request flag and grouping) ──
const types = (items) => JSON.parse(JSON.stringify(items.map(i => i.type)));
function autoBlockBox(on) {
  const BEGIN = '// ── auto-turn helpers (begin) ──', END = '// ── auto-turn helpers (end) ──';
  const a = app.indexOf(BEGIN), b = app.indexOf(END);
  assert.ok(a >= 0 && b > a);
  const ctx = vm.createContext({ simpleOn: () => on.v });
  vm.runInContext(app.slice(a, b), ctx);
  return ctx;
}
test('desktop: in Simple an entry with no origin.kind and no by is not a hub turn (autoGroupHistory); Advanced groups it as before', () => {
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
test('desktop: a memory-tidy-looking line with no origin or by is not a tidy run in Simple', () => {
  const on = { v: true };
  const box = autoBlockBox(on);
  const typed = { ts: 't1', role: 'user', content: '[Context compression, from the hub] hello' };
  const reply = { ts: 't2', role: 'assistant', content: 'ok' };
  assert.strictEqual(box.autoTidyRun([typed, reply], 0, { simple: on.v }), null);
  on.v = false;
  assert.ok(box.autoTidyRun([typed, reply], 0, { simple: on.v }));
});

test('desktop: the main-view history fetch passes simple=1 in Simple and not in Advanced', async () => {
  const src = extract('soloHistoryFetch');
  assert.match(src, /chatViewHistoryUrl\(agentName, \{ view, before, simple: typeof simpleOn === 'function' && simpleOn\(\) \}\)/);
  const urls = [];
  const on = { v: true };
  const ctx = vm.createContext({ simpleOn: () => on.v, chatViewHistoryUrl: V.chatViewHistoryUrl, fetch: async (u) => { urls.push(u); return { ok: true, json: async () => ({ history: [], next: null }) }; } });
  vm.runInContext(src, ctx);
  await ctx.soloHistoryFetch('forge', 'main', null);
  on.v = false;
  await ctx.soloHistoryFetch('forge', 'main', null);
  assert.ok(urls[0].endsWith('&simple=1'), urls[0]);
  assert.ok(!urls[1].includes('simple'), urls[1]);
  // every other history URL the page builds for a list read is the all view or the whole log, never the main view
  for (const m of app.matchAll(/\/api\/history\/\$\{encodeURIComponent\([^)]*\)\}[^`]*/g)) assert.ok(!/view=main/.test(m[0]), m[0]);
});

test('desktop: in Simple an origin-less by:"program" line no hub prefix matches is a hub turn (autoGroupHistory, autoTidyRun); Advanced unchanged', () => {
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
    assert.deepStrictEqual(JSON.parse(JSON.stringify(A.autoPageInfoOf(prog, S))), { kind: 'notice', from: null, label: 'Message from a program' });
    assert.strictEqual(A.autoPageInfoOf(prog, N), null);
    // a person's line, an unmarked line and an interjection stay the person's
    for (const e of [{ ...prog, by: 'person' }, { ts: 't1', role: 'user', content: text }, { ...prog, interjection: { id: 'x' } }]) assert.strictEqual(box.autoPageInfoOf(e, S), null);
  }
  assert.strictEqual(box.autoTidyRun([{ ts: 't1', role: 'user', content: 'Summarize', by: 'program' }, reply], 0, { simple: true }), null);
});
