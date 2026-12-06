'use strict';
// "Waiting for you" (lib/ui-tasks.js, app.js, mobile.js): the question itself, who asked, an answer box with Send, Not needed,
// Go to the question (openChat with { at, turnId }), the folded Older line, and the chat finding the question (TasksView.showQuestion).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();
const NOW = at(7, 0);
const DAY = at(0, 0);
const MIN = 60000;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\s ]+/g, ' ');

const LEAD = { name: 'doc', display: 'Doc', icon: '\u{1FA7A}' };
const ASKED = at(6, 40);
const waitingItem = (o = {}) => ({
  id: 'pj-1', title: 'Fix the printer setup', what: 'The printer prints again.', lead: LEAD, helping: 0, state: 'waiting_you',
  line: { label: 'Needs your answer:', text: 'old text' }, lineAt: ASKED, eta: null, waitingSince: ASKED, startedAt: at(5, 0), endedAt: null,
  person: { name: 'Owner', words: 'Fix it', at: at(4, 58), own: true }, who: ['Doc'], work: [],
  asker: 'maestro', askerName: 'Maestro', question: 'Approve the $180 survey booking for Thursday?', askedAt: new Date(ASKED).toISOString(), turnId: 't-42',
  link: { agent: 'maestro', at: new Date(ASKED).toISOString(), turnId: 't-42' }, older: false, ...o,
});
const view = (projects) => ({ ok: true, v: 3, now: NOW, dayStart: DAY, projects, housekeeping: [] });

// ── the drawn item ──
test('a waiting item shows the question in full, who asked and when, an answer box with Send, Not needed, Go to the question and Open the chat with', () => {
  const long = 'Approve step 0? ' + 'It is the cheapest of the three quotes. '.repeat(30);
  const h = T.render(view([waitingItem({ question: long })]));
  const t = text(h);
  assert.ok(t.includes(long.trim()), 'the question is not cut');
  assert.match(t, /Asked by Maestro, 6:40 AM/);
  assert.match(h, /<textarea class="tv-ans" rows="1" data-tv-ans="pj-1"/);
  assert.match(h, /data-tv-send="pj-1" data-tv-asker="maestro">Send<\/button>/);
  assert.match(h, /data-tv-notneeded="pj-1">Not needed<\/button>/);
  assert.match(h, /<button type="button" class="tv-btn tv-go tv-goask" data-tv-chat="maestro" data-tv-at="\d+" data-tv-turn="t-42" data-tv-ask="1">Go to the question<\/button>/);
  assert.match(h, /data-tv-chat="maestro" data-tv-ask="1"|data-tv-chat="maestro">Open the chat with Maestro<\/button>/);
  assert.match(h, /Open the chat with Maestro/);
  assert.doesNotMatch(h, /Go to the question →/, 'the old arrow link is not drawn beside it');
  assert.match(h, /Waiting for you/);
});

test('a hostile question, name and draft are escaped', () => {
  const evil = '<img src=x onerror=alert(1)> "q" \'s\' & <script>boom()</script>';
  const h = T.render(view([waitingItem({ question: evil, askerName: evil, title: evil })]), { draft: { 'pj-1': evil } });
  assert.doesNotMatch(h, /<img src=x|<script>/);
  assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(h, /<textarea[^>]*>&lt;img src=x/, 'the typed draft comes back escaped');
});

test('without a question (an old answer, a live ask_user) the row is the old one with its arrow link', () => {
  const old = waitingItem({ question: undefined, asker: undefined, askerName: undefined, link: { kind: 'question', agent: 'doc', turnId: null, requestId: 'q-7' } });
  const h = T.render(view([old]));
  assert.match(h, /Go to the question →/);
  assert.doesNotMatch(h, /tv-ans/);
});

test('Older: folded by default with its count, not in Waiting for you or the summary; opened it lists the same items without an answer box', () => {
  const data = view([waitingItem({ id: 'w-new' }), waitingItem({ id: 'w-old', older: true, question: 'Still needed?' }), waitingItem({ id: 'w-old2', older: true })]);
  const h = T.render(data);
  assert.match(h, /1 waiting for you/);
  assert.match(h, /data-sec="older"/);
  assert.match(h, /aria-expanded="false"><span class="tv-tw" aria-hidden="true">▸<\/span><span class="tv-st">Older<\/span> <span class="tv-n">\(2\)<\/span>/);
  assert.doesNotMatch(h, /Still needed\?/, 'folded: the older items are not drawn');
  const wait = h.slice(h.indexOf('data-sec="waiting"'), h.indexOf('data-sec="older"'));
  assert.doesNotMatch(wait, /w-old/);
  const o = T.render(data, { open: { 'sec:older': true } });
  const older = o.slice(o.indexOf('data-sec="older"'));
  assert.match(older, /Still needed\?/);
  assert.match(older, /Not needed/);
  assert.match(older, /Go to the question/);
  assert.doesNotMatch(older, /tv-ans|tv-send|>Send</);
});

test('only older items waiting: the Older line is still there', () => {
  const h = T.render(view([waitingItem({ older: true })]));
  assert.match(h, /data-sec="older"/);
  assert.doesNotMatch(h, /data-sec="waiting"/);
});

test('phone and desktop draw the same words (one shared view); the hosts carry no wording of their own', () => {
  const d = view([waitingItem(), waitingItem({ id: 'o', older: true })]);
  assert.equal(T.render(d, { open: { 'sec:older': true } }), T.render(d, { open: { 'sec:older': true } }));
  for (const f of ['app.js', 'mobile.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /The question is further up in this chat/, f + ' has no copy of the line');
    assert.doesNotMatch(src, /Asked by \{name\}|Not needed'/, f);
    assert.match(src, /TasksView\.host\(\{ openChat: tasksOpenChatAt, answer: tasksAnswer \}\)/, f);
    assert.match(src, /TasksView\.showQuestion\(/, f);
  }
  assert.equal(T.WORDS.waiting.furtherUp, 'The question is further up in this chat.');
});

// ── the browser part: the box, Send, Not needed, Go to the question ──
function harness(answers, opts) {
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {},
    contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  let i = 0;
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const calls = [];
  global.fetch = async (url, o) => { calls.push([url, o]); const a = answers[Math.min(i++, answers.length - 1)]; return a === 'post' ? { ok: true, json: async () => ({ ok: true }) } : a ? { ok: true, json: async () => a } : { ok: false }; };
  const realSet = global.setInterval, realTo = global.setTimeout;
  global.setInterval = () => 1;
  global.setTimeout = (fn, ms) => (ms === 2000 || ms === 8000 ? 98 : realTo(fn, ms));
  T.open(box, opts || {});
  return { box, calls, done: () => { T.close(); global.setInterval = realSet; global.setTimeout = realTo; delete global.document; delete global.fetch; } };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const attrsOf = (html, re) => { const m = re.exec(html); assert.ok(m, 'drawn: ' + re); return Object.fromEntries([...m[1].matchAll(/(data-tv[\w-]*)="([^"]*)"/g)].map((a) => [a[1], a[2]])); };
const btn = (attrs) => ({ hasAttribute: (k) => k in attrs, getAttribute: (k) => (k in attrs ? attrs[k] : null) });

test('Go to the question calls openChat(asker, { at, turnId }); Open the chat with calls openChat(asker, null)', async () => {
  const opened = [];
  const { box, done } = harness([view([waitingItem()])], { openChat: (a, r) => opened.push([a, r]) });
  try {
    await tick();
    const html = box.innerHTML;
    box.handlers.click({ target: { closest: () => btn(attrsOf(html, /<button([^>]*)>Go to the question<\/button>/)) } });
    box.handlers.click({ target: { closest: () => btn(attrsOf(html, /<button([^>]*)>Open the chat with Maestro<\/button>/)) } });
    assert.deepEqual(opened, [['maestro', { at: ASKED, turnId: 't-42' }], ['maestro', null]]);
  } finally { done(); }
});

test('Send hands the typed words to the page\'s own send (answer) for the asker; an empty box sends nothing', async () => {
  const sent = [];
  const { box, done } = harness([view([waitingItem()])], { answer: (a, t) => sent.push([a, t]) });
  try {
    await tick();
    const sendBtn = btn(attrsOf(box.innerHTML, /<button([^>]*)>Send<\/button>/));
    const closest = () => sendBtn;
    box.handlers.click({ target: { closest } });
    assert.deepEqual(sent, [], 'nothing typed: nothing sent');
    box.handlers.input({ target: { getAttribute: (k) => (k === 'data-tv-ans' ? 'pj-1' : null), value: 'Yes, book it' } });
    box.handlers.click({ target: { closest } });
    assert.deepEqual(sent, [['maestro', 'Yes, book it']]);
    box.handlers.click({ target: { closest } });
    assert.equal(sent.length, 1, 'the box is empty again');
  } finally { done(); }
});

test('typing in the box keeps the text over a redraw, and a press in the box never opens or closes the row', async () => {
  const { box, done } = harness([view([waitingItem()])], {});
  try {
    await tick();
    box.handlers.input({ target: { getAttribute: (k) => (k === 'data-tv-ans' ? 'pj-1' : null), value: 'half an ans' } });
    T._state.html = ''; T.refresh && await T.refresh();
    assert.match(box.innerHTML, /<textarea[^>]*>half an ans<\/textarea>/);
    const before = JSON.stringify(T._state.open);
    box.handlers.click({ target: { closest: () => btn({ 'data-tv-ans': 'pj-1' }) } });
    assert.equal(JSON.stringify(T._state.open), before);
  } finally { done(); }
});

test('Not needed posts to /api/projects/:id/not-needed and looks at the list again; a refusal shows a line', async () => {
  const { box, calls, done } = harness([view([waitingItem()]), 'post', view([])], {});
  try {
    await tick();
    box.handlers.click({ target: { closest: () => btn({ 'data-tv-notneeded': 'pj-1' }) } });
    await tick(); await tick();
    const post = calls.find(([u]) => /not-needed/.test(u));
    assert.ok(post);
    assert.equal(post[0], '/api/projects/pj-1/not-needed');
    assert.equal(post[1].method, 'POST');
    assert.equal(calls[calls.length - 1][0], '/api/tasks', 'the list is fetched again');
    assert.doesNotMatch(box.innerHTML, /tv-ans/, 'the item is gone');
  } finally { done(); }
  const h2 = harness([view([waitingItem()]), null, view([waitingItem()])], {});
  try {
    await tick();
    h2.box.handlers.click({ target: { closest: () => btn({ 'data-tv-notneeded': 'pj-1' }) } });
    await tick(); await tick();
    assert.match(h2.box.innerHTML, /Could not clear it\. Try again\./);
  } finally { h2.done(); }
});

// ── the chat finds the question (a stand-in DOM) ──
class El {
  constructor(attrs = {}, cls = []) { this.attrs = { ...attrs }; this.children = []; this.parentElement = null; this.hidden = false; this.cls = new Set(cls); this.scrolled = null; this.clicks = 0;
    const self = this; this.classList = { add: (c) => self.cls.add(c), remove: (c) => self.cls.delete(c), contains: (c) => self.cls.has(c) }; }
  add(...k) { for (const c of k) { c.parentElement = this; this.children.push(c); } return this; }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { const p = this.parentElement; return p ? p.children[p.children.indexOf(this) + 1] || null : null; }
  get previousElementSibling() { const p = this.parentElement; return p ? p.children[p.children.indexOf(this) - 1] || null : null; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel);
    return this.all().filter((e) => m && (m[2] === undefined ? m[1] in e.attrs : e.attrs[m[1]] === m[2]));
  }
  scrollIntoView(o) { this.scrolled = o; }
  appendChild(c) { return this.add(c); }
}
// a chat: a message, a folded card (head + hidden body) holding the prompt and the reply, then a message
function chat() {
  const root = new El();
  const early = new El({ 'data-ts': String(at(5, 0)), 'data-role': 'assistant' });
  const head = new El({ 'aria-expanded': 'false' }); const body = new El(); body.hidden = true;
  const prompt = new El({ 'data-ts': String(at(6, 39)), 'data-role': 'user', 'data-turn-id': 't-42' });
  const reply = new El({ 'data-ts': String(at(6, 41)), 'data-role': 'assistant' });
  body.add(prompt, reply);
  const card = new El({ 'data-turn-id': 't-42' }, ['auto-card']); card.add(head, body);
  const late = new El({ 'data-ts': String(at(6, 55)), 'data-role': 'assistant' });
  root.add(early, card, late);
  return { root, early, head, body, prompt, reply, card, late };
}
const shown = (fn) => {
  const realTo = global.setTimeout, timers = [];
  global.setTimeout = (f, ms) => { timers.push([f, ms]); return timers.length; };
  try { return { ...fn(), timers }; } finally { global.setTimeout = realTo; }
};

test('openChat req { turnId }: the turn\'s card is found, unfolded with the page\'s fold toggle, scrolled to the middle and outlined for 2.5 s', () => {
  const c = chat();
  const unfolded = [];
  const r = shown(() => ({ el: T.showQuestion(c.root, { at: ASKED, turnId: 't-42' }, { unfold: (h, b) => { unfolded.push([h, b]); b.hidden = false; }, note: () => assert.fail('found') }) }));
  assert.equal(r.el, c.card);
  assert.deepEqual(unfolded, [[c.head, c.body]]);
  assert.equal(c.body.hidden, false);
  assert.deepEqual(c.card.scrolled && c.card.scrolled.block, 'center');
  assert.ok(c.card.cls.has('tv-asked'));
  const t = r.timers.find(([, ms]) => ms === 2500);
  assert.ok(t, 'removed after 2.5 s');
  t[0]();
  assert.ok(!c.card.cls.has('tv-asked'));
});

test('openChat req without a turn id: the first assistant message at or after "at" (a message inside a folded card unfolds it)', () => {
  const c = chat();
  const r = shown(() => ({ el: T.showQuestion(c.root, { at: new Date(at(6, 40)).toISOString(), turnId: null }, { unfold: (h, b) => { b.hidden = false; } }) }));
  assert.equal(r.el, c.reply, 'not the earlier message, not the later one');
  assert.equal(c.body.hidden, false, 'its folded card is open');
  assert.ok(c.reply.cls.has('tv-asked'));
  assert.ok(c.reply.scrolled);
  const c2 = chat();
  assert.equal(shown(() => ({ el: T.showQuestion(c2.root, { at: at(6, 50), turnId: 'unknown-turn' }, {}) })).el, c2.late, 'an unknown turn id falls back to the time');
});

test('openChat req not found in the loaded history: "The question is further up in this chat."', () => {
  const c = chat();
  const notes = [];
  const r = shown(() => ({ el: T.showQuestion(c.root, { at: at(9, 0), turnId: 'gone' }, { note: (x) => notes.push(x) }) }));
  assert.equal(r.el, null);
  assert.deepEqual(notes, ['The question is further up in this chat.']);
  assert.ok(![c.card, c.early, c.late].some((e) => e.cls.has('tv-asked')));
});

test('the built-in unfold works without a hook (head aria-expanded, body shown); a stack around a card is opened first', () => {
  const root = new El();
  const sh = new El({ 'aria-expanded': 'false' }); const sb = new El(); sb.hidden = true;
  const ch = new El({ 'aria-expanded': 'false' }); const cb = new El(); cb.hidden = true;
  const inner = new El({ 'data-ts': String(at(6, 41)), 'data-role': 'assistant' });
  cb.add(inner); const card = new El({}, ['auto-card']); card.add(ch, cb); sb.add(card);
  const stack = new El({}, ['auto-stack']); stack.add(sh, sb); root.add(stack);
  const order = [];
  shown(() => T.showQuestion(root, { at: at(6, 40) }, { unfold: (h, b) => { order.push(b); b.hidden = false; } }));
  assert.deepEqual(order, [sb, cb], 'outer first');
  const c = chat();
  shown(() => T.showQuestion(c.root, { turnId: 't-42' }));
  assert.equal(c.head.getAttribute('aria-expanded'), 'true');
  assert.equal(c.body.hidden, false);
});

test('a request with neither a time nor a turn does nothing (an old openChat(agent, requestId) call)', () => {
  const c = chat();
  assert.equal(T.showQuestion(c.root, 'q-7', {}), null);
  assert.equal(T.showQuestion(c.root, null, {}), null);
  assert.equal(T.showQuestion(c.root, {}, {}), null);
});

// ── the hosts ──
test('desktop host: Go to the question opens the asker\'s chat, waits for its history, then shows the question; Send uses the chat\'s own send', () => {
  const src = read('app.js');
  assert.match(src, /function tasksOpenChatAt\(name, req\) \{[\s\S]*?startSoloChat\(name, a\.model \|\| ''\);[\s\S]*?historyLoaded\)\.then\(\(\) => setTimeout\(\(\) => soloShowAsked\(id, want\), 150\)\)/);
  assert.match(src, /function soloShowAsked\(chatId, req\) \{[\s\S]*?TasksView\.showQuestion\(panel, req, \{ unfold: \(head, body\) => foldToggle\(head, body, true\), note: \(text\) => appendSystemNotice\(chatId, text\) \}\)/);
  assert.match(src, /function tasksAnswer\(name, text\) \{[\s\S]*?input\.value = text;[\s\S]*?sendSoloMessage\(id\);/);
  assert.match(src, /askTag\(document\.getElementById\(hid\), msg, into\)/, 'history messages carry data-ts, data-role, data-turn-id');
  assert.match(src, /setAttribute\('data-ts', String\(t\)\)/);
  assert.match(src, /card\.wrap\.setAttribute\('data-turn-id', String\(ev\.turnId\)\)/, 'live hub cards carry their turn id');
  assert.match(src, /const openChat = \(name\) => \{ const a = AGENTS\.find\(\(x\) => x\.name === name\); if \(a\) startSoloChat\(name/, 'the old line is untouched');
});

test('phone host: Go to the question and Send go through openChat, then showQuestion / sendMessage()', () => {
  const src = read('mobile.js');
  assert.match(src, /function tasksOpenChatAt\(agent, req\) \{[\s\S]*?navigate\('chat', agent\);/);
  assert.match(src, /function tasksAnswer\(agent, text\) \{[\s\S]*?navigate\('chat', agent\);/);
  assert.match(src, /if \(w\.text\) \{ const input = \$\('msg-input'\); if \(input\) \{ input\.value = w\.text; sendMessage\(\); \} return; \}/);
  assert.match(src, /TasksView\.showQuestion\(chatEl\(\), w\.req, \{ unfold: \(head, body\) => \{ if \(body\.hidden\) head\.click\(\); \}, note: \(text\) => addNote\(text\) \}\)/);
  assert.match(src, /scrollChat\(true\);\n  if \(askWanted\) askWantedApply\(name\);/, 'carried out when the chat has drawn its history');
  assert.match(src, /askTag\(bubble, m\);/);
  assert.match(src, /askTag\(b\.el, m\);/);
  assert.match(src, /openChat: \(agent\) => \{ if \(agent && agentByName\(agent\)\) navigate\('chat', agent\); \}/, 'the old option is untouched');
});

test('the chat tags it draws: both pages put data-ts, data-role and data-turn-id on messages and cards through one small helper', () => {
  for (const f of ['app.js', 'mobile.js']) {
    const src = read(f);
    const m = /function askTag\([^)]*\) \{[\s\S]*?\n\s{0,4}\}\n/.exec(src);
    assert.ok(m, f);
    for (const a of ['data-ts', 'data-role', 'data-turn-id']) assert.ok(m[0].includes(a), f + ' ' + a);
    assert.match(m[0], /msg\.turn_id|m\.turn_id/);
  }
});
