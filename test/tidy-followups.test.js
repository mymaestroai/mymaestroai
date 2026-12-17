'use strict';
// Memory-tidying follow-ups on the chat pages (desktop, phone, Simple):
//  1. a finished tidying (the hub's "[Context compression, from the hub]" prompt and the agent's reply) is ONE line "✓ Memory tidied" in history
//  2. phone order with two devices: a waiting message of this phone is placed when its turn starts, below the other device's message and answer
//  3. a message held while the agent tidied is a plain user message with a small label, never "[Interjection]"
//  4. "sent from another device" is a quiet grey note on the desktop
//  5. the start banner never says "(notes only)"
// Neutral names throughout (owner, sam, scribe, helper).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { autoInfoOf, autoGroupHistory, autoTidyRun, autoIsTidyText } = require('../lib/ui-auto-turns.js');
const { interjectionHeld, interjectionView } = require('../lib/ui-interjection.js');
const simple = require('../lib/ui-simple.js');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js');
const mob = read('mobile.js');
const html = read('index.html');

const TIDY = '[Context compression, from the hub] Your context is getting full. Write your Records, then the brief.';
const RESUME = '[Resumed after compression, from the hub] Your previous session was closed.';
const u = (content, extra = {}) => ({ role: 'user', content, ts: '2026-11-11T10:00:00Z', ...extra });
const a = (content, extra = {}) => ({ role: 'assistant', content, ts: '2026-11-11T10:01:00Z', ...extra });
const tidyPrompt = (extra = {}) => u(TIDY, { origin: { kind: 'task', from: 'hub', label: 'context compression' }, ...extra });

// Source of one top-level function (brace matched), whatever its indentation.
function fnSource(src, name) {
  const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
  assert.ok(m, `${name} found`);
  let i = src.indexOf('{', m.index + m[0].length);
  // skip the parameter list's own braces (a default object): the body starts at the first "{" after the closing ")"
  let depthParen = 1, p = m.index + m[0].length;
  for (; p < src.length && depthParen > 0; p++) { if (src[p] === '(') depthParen++; else if (src[p] === ')') depthParen--; }
  i = src.indexOf('{', p);
  let depth = 0, j = i;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (depth === 0) break; } }
  return src.slice(m.index, j + 1);
}
const load = (src, names, ctx = {}) => {
  const code = names.map((n) => fnSource(src, n)).join('\n') + `\nthis.__out = { ${names.join(', ')} };`;
  const sandbox = { ...ctx };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.__out;
};

// ── 1. reload shows what live showed ───────────────────────────────────────────────────────────────
test('1: the tidying prompt (by origin, by its words, with or without an origin label) is recognised', () => {
  assert.equal(autoIsTidyText(TIDY), true);
  assert.equal(autoIsTidyText('[Context compression, part 2 of 3, from the hub] slice'), true, 'assisted mode slices');
  assert.equal(autoIsTidyText('[Context compression, final step, from the hub] brief'), true);
  assert.equal(autoIsTidyText('please compress the context'), false);
  assert.equal(autoInfoOf(tidyPrompt()).tidy, true);
  assert.equal(autoInfoOf(u(TIDY, { origin: { kind: 'task' } })).tidy, true, 'an archive row keeps only the origin kind: the words say it');
  assert.equal(autoInfoOf(u(TIDY)).tidy, true, 'no origin at all');
  assert.equal(autoInfoOf(u('[Resumed after compression, from the hub] x')).tidy, undefined, 'the resume turn keeps its own treatment');
  assert.equal(autoInfoOf(u('[Resumed after compression, from the hub] x')).label, 'Back after tidying its memory');
  assert.equal(autoInfoOf(u('x', { origin: { kind: 'task', label: 'something else' } })).tidy, undefined);
});

test('1: prompt + reply become ONE "✓ Memory tidied" item, in place, and nothing else of the pair is drawn', () => {
  const h = [u('OWNER-MSG-1'), a('answer one'), tidyPrompt(), a('Brief written.'), u('sam says hello'), a('hello')];
  const items = autoGroupHistory(h);
  assert.deepStrictEqual(items.map((i) => i.type), ['entry', 'entry', 'tidy', 'entry', 'entry']);
  const t = items.find((i) => i.type === 'tidy');
  assert.equal(t.text, '✓ Memory tidied');
  assert.deepStrictEqual(t.indexes, [2, 3]);
  // no item points at the prompt or the "Brief written." reply any more
  const drawn = items.filter((i) => i.type === 'entry').map((i) => i.index);
  assert.ok(!drawn.includes(2) && !drawn.includes(3));
  assert.ok(!JSON.stringify(items).includes('Brief written'));
});

test('1: the same for an archive-style prompt (origin kind only) and for the text-only prompt', () => {
  for (const p of [u(TIDY, { origin: { kind: 'task' } }), u(TIDY)]) {
    const items = autoGroupHistory([p, a('Brief written.')]);
    assert.deepStrictEqual(items.map((i) => i.type), ['tidy']);
  }
});

test('1: the run that reset the session says so when the resume prompt follows; the resume turn itself keeps its card', () => {
  const h = [tidyPrompt(), a('Brief written.'), u(RESUME), a('I was in the middle of X.')];
  const items = autoGroupHistory(h);
  assert.equal(items[0].type, 'tidy');
  assert.equal(items[0].text, '✓ Memory tidied, fresh session started');
  assert.equal(items[1].type, 'card');
  assert.equal(items[1].label, 'Back after tidying its memory');
});

test('1: assisted mode (several prompts and replies) is still one line; a run still going is not a line', () => {
  const slice = (n) => u(`[Context compression, part ${n} of 2, from the hub] slice`, { origin: { kind: 'task', label: 'context compression' } });
  const items = autoGroupHistory([slice(1), a('Records updated'), slice(2), a('nothing new'), u('[Context compression, final step, from the hub] brief', { origin: { kind: 'task', label: 'context compression' } }), a('Brief written.')]);
  assert.deepStrictEqual(items.map((i) => i.type), ['tidy']);
  assert.equal(autoTidyRun([tidyPrompt()], 0), null, 'no reply yet: the live banner covers it');
  assert.equal(autoTidyRun([tidyPrompt(), a('Brief wri', { inProgress: true })], 0), null, 'a reply in progress: not finished');
});

test('1: a message held while the agent tidied (saved between the prompt and the reply) is its own message after the line, not an orphan "Brief written." bubble', () => {
  const held = u('[OPERATOR INTERJECTION]: API-MSG-2 from a mail watcher', { interjection: { id: 'ij-1', transport: 'after-compression' } });
  const h = [tidyPrompt(), held, a('Brief written.')];
  const items = autoGroupHistory(h);
  assert.deepStrictEqual(items.map((i) => i.type), ['tidy', 'entry']);
  assert.equal(items[1].index, 1);
  assert.ok(!items.some((i) => i.type === 'entry' && i.index === 2), 'the reply is not drawn as a bubble');
});

test('1: desktop and phone pages carry the same helpers as the lib, and draw the tidy item', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mob]]) {
    for (const fn of ['autoIsTidyText', 'autoTidyRun']) {
      const copy = fnSource(src, fn).split('\n').map((l) => l.trim()).join('\n');
      const lib = fnSource(read('lib/ui-auto-turns.js'), fn).split('\n').map((l) => l.trim()).join('\n');
      assert.equal(copy, lib, `${name}: ${fn} is a byte-identical copy (indentation aside)`);
    }
  }
  assert.match(app, /item\.type === 'tidy'\) foldRenderHistoryTidy\(draw, item, panelEl\)/);
  assert.match(mob, /it\.type === 'tidy'\) addNote\(it\.text\)/);
  // the live turn: the card of a tidying is hidden (the banner then "✓ Memory tidied" is what shows), as after a reload
  assert.match(app, /foldHideTidy\(card, info\)/);
  assert.match(mob, /info && info\.tidy === true && card\) card\.wrap\.classList\.add\('chat-view-hidden'\)/);
});

// tidy-followups-2: the check needs a reply after the prompt ({ replied: true }); a lone prompt is hidden (see tidy-followups-2.test.js)
test('1: Simple labels the tidying prompt "✓ Memory tidied" (every variant), and still hides the resume prompt', () => {
  assert.deepStrictEqual(simple.autoNote(TIDY, { replied: true }), { label: '✓ Memory tidied' });
  assert.deepStrictEqual(simple.autoNote('[Context compression, part 1 of 3, from the hub] slice', { replied: true }), { label: '✓ Memory tidied' });
  assert.deepStrictEqual(simple.autoNote('[Context compression, final step, from the hub] brief', { replied: true }), { label: '✓ Memory tidied' });
  assert.deepStrictEqual(simple.autoNote(RESUME), { label: null, hide: true });
  assert.equal(simple.autoNote('compress my notes please'), null);
});

// ── 2. phone order with two devices ───────────────────────────────────────────────────────────────
function fakeChat() {
  const kids = [];
  const mk = (name) => ({ name, parentNode: null });
  const host = { kids, appendChild(el) { const i = kids.indexOf(el); if (i >= 0) kids.splice(i, 1); kids.push(el); el.parentNode = host; return el; } };
  const add = (name) => host.appendChild(mk(name));
  return { host, add, order: () => kids.map((k) => k.name) };
}

test('2: a waiting message of this phone is lifted below the other device\'s message and its answer; its own turn start places it again', () => {
  const chat = fakeChat();
  const waiting = [];
  const ctx = { qomWaiting: () => waiting };
  const { qomLiftEl, qomLiftWaiting } = load(mob, ['qomLiftEl', 'qomLiftWaiting'], ctx);
  // the phone typed PHONE-MSG-3 while the agent tidied: drawn at once, with its waiting line
  const phoneMsg = chat.add('PHONE-MSG-3'); const phoneLine = chat.add('waiting line');
  waiting.push({ userEl: phoneMsg, line: phoneLine });
  // the desktop's OWNER-MSG-1 turn starts: its note, message and reply bubble are drawn at the end (the old behaviour left PHONE-MSG-3 above them)
  chat.add('sent from another device'); chat.add('OWNER-MSG-1'); chat.add('answer to OWNER-MSG-1');
  assert.deepStrictEqual(chat.order(), ['PHONE-MSG-3', 'waiting line', 'sent from another device', 'OWNER-MSG-1', 'answer to OWNER-MSG-1']);
  qomLiftWaiting('owner-agent');
  assert.deepStrictEqual(chat.order(), ['sent from another device', 'OWNER-MSG-1', 'answer to OWNER-MSG-1', 'PHONE-MSG-3', 'waiting line'], 'sent order, each answer under its own question');
  // its own turn starts (the waiting line goes, the stream draws its answer after it)
  chat.host.kids.splice(chat.host.kids.indexOf(phoneLine), 1);
  chat.add('late note');   // anything drawn since
  qomLiftEl(phoneMsg);
  assert.deepStrictEqual(chat.order().slice(-2), ['late note', 'PHONE-MSG-3']);
  qomLiftEl(null); qomLiftEl({});   // nothing to lift: no throw
});

test('2: the placement runs when the other device\'s turn is drawn and when this phone\'s own turn starts (source pins)', () => {
  const ts = fnSource(mob, 'onTurnStart');
  assert.match(ts, /const b = card \? withRenderTarget\(card\.body, paint\) : paint\(\);\s*\n\s*if \(!card && typeof qomLiftWaiting === 'function'\) qomLiftWaiting\(ev\.agent\);/);
  const st = fnSource(mob, 'qomStarted');
  assert.match(st, /qomEnd\(w, true\);\s*\n\s*qomLiftEl\(w\.userEl\);/);
});

// ── 3. a held outside message ─────────────────────────────────────────────────────────────────────
test('3: a held message is a plain user message under a small label, never "[Interjection]"', () => {
  const held = u('[OPERATOR INTERJECTION]: API-MSG-2 from a mail watcher', { interjection: { id: 'ij-1', transport: 'after-compression' } });
  const v = interjectionHeld(held);
  assert.deepStrictEqual({ ...v }, { text: 'API-MSG-2 from a mail watcher', emergency: false, label: 'sent from outside this chat' });
  assert.ok(!/\[Interjection\]/.test(v.text) && !/\[Interjection\]/.test(v.label));
  assert.equal(interjectionHeld(u('[EMERGENCY INTERJECTION]: stop', { interjection: { id: 'x', transport: 'after-compression', priority: 'emergency' } })).label, 'sent from outside this chat (emergency)');
  // an interjection the person types into a running turn keeps its marker (its history line has another transport)
  assert.equal(interjectionHeld(u('[OPERATOR INTERJECTION]: hurry', { interjection: { id: 'y', transport: 'sdk' } })), null);
  assert.equal(interjectionHeld(u('plain')), null);
  assert.ok(interjectionView(held), 'the generic view still reads it');
});

test('3: desktop history draws it without the marker; the live draw at the end of a tidying uses the same text; phone too', () => {
  assert.match(app, /heldView \? heldView\.text : ijView \? \(simpleDraw \? ijView\.text : interjectionBubbleText\(ijView\)\) : msg\.content/);   // Simple: the person's interjection plain (ui-simple-traffic-desktop)
  assert.match(app, /if \(heldView && notice\) appendSystemNotice\(chatId, heldInterjectionNotice\(heldView, msg\.ts\)\);/);
  assert.match(app, /if \(!ev\.busy && ev\.ok !== false && !ev\.error\) compactionDrawHeld\(chat\);/);
  const drawLive = fnSource(app, 'compactionDrawHeld');
  assert.ok(!/Interjection\]/.test(drawLive), 'no bracketed marker in the live draw');
  assert.match(drawLive, /appendMessage\(chat\.id, 'user', held\.text\)/);
  assert.match(mob, /if \(!ev\.busy && ev\.ok !== false && !ev\.error\) compactionDrawHeld\(ev\.agent\);/);
  const phoneLive = fnSource(mob, 'compactionDrawHeld');
  assert.ok(!/Interjection\]/.test(phoneLive));
  assert.match(phoneLive, /addUserBubble\(held\.text/);
  assert.match(fnSource(mob, 'renderEntry'), /if \(ij && !held\) addNote\(/, 'no "⤵ interjection" note for a held message');
});

test('3: the desktop label function says "sent from outside this chat" with the time, and the page shows it as a grey note', () => {
  const { heldInterjectionNotice } = load(app, ['heldInterjectionNotice']);
  const text = heldInterjectionNotice({ label: 'sent from outside this chat' }, '2026-11-28T18:12:00Z');
  assert.match(text, /^⚡ sent from outside this chat — /);
  assert.ok(!/Interjection/.test(text));
  assert.match(app, /\/\^⚡ \(sent from another device\|sent from outside this chat\)\/\.test\(text\)\) variant = 'note'/);
});

// ── 4. "sent from another device" is grey ─────────────────────────────────────────────────────────
test('4: the desktop draws "sent from another device" as a grey note (no amber class, no amber colour)', () => {
  const made = [];
  const document = { getElementById: () => ({ appendChild: (d) => made.push(d) }), createElement: () => ({ className: '', textContent: '', set innerHTML(v) { this.textContent = v; } }) };
  const { appendSystemNotice } = load(app, ['appendSystemNotice'], { document, busyCardKeepLast() {}, autoScroll() {} });
  const div = appendSystemNotice('c1', '⚡ sent from another device — Sat, Nov 28, 1:12 PM');
  assert.equal(div.className, 'system-notice notice-note');
  assert.ok(!/notice-(working|failed|tiger|round)/.test(div.className));
  // the other notices keep their classes
  assert.equal(appendSystemNotice('c1', '⚡ consulted by sam — now').className, 'system-notice');
  assert.equal(appendSystemNotice('c1', '✓ Memory tidied', 'complete').className, 'system-notice notice-complete');
  // the CSS of the note: muted text colour, no amber background or border
  const rule = /\.system-notice\.notice-note \{([^}]*)\}/.exec(html);
  assert.ok(rule, 'the note has its own rule');
  assert.match(rule[1], /color: var\(--auto-time-text\)/);
  assert.match(rule[1], /background: transparent/);
  assert.match(rule[1], /border: 0/);
  assert.ok(!/warning|245|166|amber|#f5a/i.test(rule[1]), 'no amber in the note');
  assert.match(html, /--auto-time-text:/, 'the muted text variable exists');
});

test('4: the phone\'s note for it is already the small grey .note (not amber)', () => {
  const mhtml = read('mobile.html');
  assert.match(mhtml, /\.note \{[^}]*color: var\(--text-tertiary\)/);
  assert.ok(!/\.note \{[^}]*(warning|amber)/.test(mhtml));
  assert.match(mob, /addNote\(`⚡ \$\{ev\.origin\?\.kind === 'user' \? 'sent from another device' : originLabel\(ev\.origin\)\} — \$\{timeLabel\(\)\}`\)/, 'the words stay');
});

// ── 5. no "(notes only)" in the banner ───────────────────────────────────────────────────────────
test('5: the start banner reads "is tidying its memory…" for every mode (desktop and phone), the mode words stay elsewhere', () => {
  for (const [page, make] of [
    ['desktop', () => {
      const texts = [];
      const chat = { id: 'c1', agent: 'scribe', display: 'Scribe', compactionNotice: null, compaction: null };
      const { onCompactionStart } = load(app, ['onCompactionStart'], { findSoloChat: () => chat, capName: (n) => n, appendSystemNotice: (id, text) => { texts.push(text); return { dataset: {} }; }, renderCompactionLine() {} });
      return { start: onCompactionStart, texts };
    }],
    ['phone', () => {
      const texts = [];
      const { onCompactionStart } = load(mob, ['onCompactionStart'], { chatOpenFor: () => true, addNote: (t) => { texts.push(t); return { dataset: {} }; }, displayName: (n) => n, scrollChat() {}, compactionServerStart: new Map() });
      return { start: onCompactionStart, texts };
    }],
  ]) {
    for (const mode of ['dry', 'on', 'assisted', 'off', undefined]) {
      const p = make();
      p.start({ agent: 'scribe', mode });
      assert.equal(p.texts.length, 1);
      assert.match(p.texts[0], /^⚙ \S+ is tidying its memory…$/, `${page} ${mode}`);
      assert.ok(!/notes only/.test(p.texts[0]), `${page} ${mode}: no "(notes only)"`);
    }
  }
  // the mode words elsewhere stay
  assert.match(app, /COMPACTION_MODE_LABEL = \{ off: 'off', dry: 'notes only'/);
  assert.match(mob, /COMPACTION_MODE_LABEL = \{ off: 'off', dry: 'notes only'/);
  for (const f of ['app.js', 'mobile.js', 'lib/ui-simple.js', 'lib/ui-auto-turns.js']) {
    assert.ok(!/tidying its memory\$\{[^}]*notes only/.test(read(f)), `${f}: no banner builds a notes-only suffix`);
  }
});

// Main view on reload (lib/chat-history filterMainView): a held outside message saved inside the tidy turn does not end it, and the
// tidy turn is kept, so the page can draw the prompt and its reply as one "✓ Memory tidied" line (not a lone "Brief written." bubble).
test('main view keeps a tidy turn whole, with a held outside message inside it', () => {
  const { filterMainView } = require('../lib/chat-history');
  const list = [
    { role: 'user', content: 'hello', ts: '2026-01-01T10:00:00Z' },
    { role: 'assistant', content: 'hi', ts: '2026-01-01T10:00:01Z' },
    { role: 'user', content: '[Context compression, from the hub] write your notes', origin: { kind: 'task', from: 'hub', label: 'context compression' }, ts: '2026-01-01T10:01:00Z' },
    { role: 'user', content: 'API-MSG from a watcher', interjection: { id: 'ij-1', transport: 'after-compression' }, ts: '2026-01-01T10:01:05Z' },
    { role: 'assistant', content: 'Brief written.', ts: '2026-01-01T10:01:30Z' },
    { role: 'user', content: 'next question', ts: '2026-01-01T10:02:00Z' },
  ];
  assert.deepStrictEqual(filterMainView(list), [true, true, true, true, true, true]);
});

test('main view: another hub-started turn is still left out, and a held message still shows', () => {
  const { filterMainView } = require('../lib/chat-history');
  const list = [
    { role: 'user', content: '[Scheduled task from helper] check the news', origin: { kind: 'schedule', from: 'helper' }, ts: '2026-01-01T10:00:00Z' },
    { role: 'user', content: 'API-MSG', interjection: { id: 'ij-2', transport: 'after-compression' }, ts: '2026-01-01T10:00:05Z' },
    { role: 'assistant', content: 'done', ts: '2026-01-01T10:00:30Z' },
  ];
  assert.deepStrictEqual(filterMainView(list), [false, true, false]);
});

test('main view: a memory tidying still running (no reply yet) stays hidden; the live banner covers it', () => {
  const { filterMainView } = require('../lib/chat-history');
  const list = [
    { role: 'user', content: 'hello', ts: '2026-01-01T10:00:00Z' },
    { role: 'user', content: '[Context compression, from the hub] write your notes', origin: { kind: 'task', from: 'hub', label: 'context compression' }, ts: '2026-01-01T10:01:00Z' },
    { role: 'user', content: 'API-MSG', interjection: { id: 'ij-3', transport: 'after-compression' }, ts: '2026-01-01T10:01:05Z' },
  ];
  assert.deepStrictEqual(filterMainView(list), [true, false, true]);
});
