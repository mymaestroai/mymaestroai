'use strict';
// lib/ui-card-header.js: who is asking and why on every card that waits for the person (question cards, the hub's change card,
// the approval cards), on the desktop page (app.js) and the phone page (mobile.js); Simple uses the same renderers. The model's
// words are checked directly; the pages' renderers are run against a small fake DOM (no jsdom here). Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const CH = require('../lib/ui-card-header.js');
const H = require('../lib/ui-settings-help.js');

const BOX = { id: 'OPT-0053', kind: 'setting', name: 'Keep this agent in a box', what: 'Runs this agent\'s commands inside a closed box.', when: 'Keep the box on for agents you share.', risk: 'Turning the box off lets the agent run commands on your computer.', def: 'Default: follow the family default.', restart: false, home: 'Agent card > Access', anchors: [] };
H.setRecords({ records: [BOX] });
const lookup = (n) => ({ hazel: { display: 'Hazel', icon: '🦉' }, sam: { display: 'Sam', icon: '🐢' } })[n] || null;

// ── the model ───────────────────────────────────────────────────────────────────────────────────────────────────
test('waitWords: plain minutes and seconds', () => {
  assert.strictEqual(CH.waitWords(600), '10 minutes');
  assert.strictEqual(CH.waitWords(60), '1 minute');
  assert.strictEqual(CH.waitWords(45), '45 seconds');
  assert.strictEqual(CH.waitWords(1), '1 second');
  assert.strictEqual(CH.waitWords(90), '1 minute 30 seconds');
  assert.strictEqual(CH.waitWords(0), '');
  assert.strictEqual(CH.waitWords(undefined), '');
});

test('ask_user: "<Name> is asking", the Why in the agent\'s words, the wait line, and the What is this? lines', () => {
  const m = CH.headerModel({ agent: 'hazel', agentDisplay: 'Hazel', agentIcon: '🦉', kind: 'ask_user', reason: 'I need to know which report to send.', reasonFrom: 'agent', waitSeconds: 600, onNoAnswer: 'nothing',
    questions: [{ question: 'Which one?', options: [{ label: 'The short one', description: 'Hazel sends the one-page summary' }, { label: 'Cancel' }] }] }, { lookupAgent: lookup });
  assert.strictEqual(m.icon, '🦉');
  assert.strictEqual(m.name, 'Hazel');
  assert.strictEqual(m.askingLine, 'Hazel is asking');
  // changed on purpose (confirm-card polish P4): the agent's words are labelled "<Name>'s reason:"
  assert.strictEqual(m.why, "Hazel's reason: I need to know which report to send.");
  assert.strictEqual(m.whyLabel, "Hazel's reason:");
  assert.strictEqual(m.waitLine, 'Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.');
  assert.strictEqual(m.restartLine, '');
  // review r1: the hub does not know what an ask_user answer does: one line, no per-button guesses (even with the agent's
  // own option descriptions or a "Cancel" label)
  assert.deepStrictEqual(m.more.lines, ['Whichever answer you choose is sent to Hazel, and Hazel decides what to do next.']);
  assert.strictEqual(m.more.cancelLine, '');
  assert.strictEqual(m.more.undoLine, '');   // review r2: no undo promise on an agent question
  assert.deepStrictEqual(m.more.sections, []);
  // a free-text question: the same line
  const t = CH.headerModel({ agent: 'sam', reason: 'x', questions: [{ question: 'Name?' }] }, { lookupAgent: lookup });
  assert.deepStrictEqual(t.more.lines, ['Whichever answer you choose is sent to Sam, and Sam decides what to do next.']);
  assert.strictEqual(t.more.cancelLine, '');
});

test('a hub-built card: "Why: <the hub\'s sentence>"; the research card says a quick run starts', () => {
  const m = CH.headerModel({ agent: 'sam', agentDisplay: 'Sam', kind: 'deep_research', reason: 'Research topic: sleep trackers.', reasonFrom: 'hub', waitSeconds: 120, onNoAnswer: 'quick-research', questions: [{ question: 'Research this?', options: [{ label: 'Quick' }, { label: 'Not now' }] }] });
  assert.strictEqual(m.why, 'Why: Research topic: sleep trackers.');
  // changed on purpose: the limit is checked when the card is built (a used-up limit is the 'research-limit' card), so the quick card promises the run plainly; the card's buttons get no guessed lines
  assert.strictEqual(m.waitLine, "Sam is waiting for your answer. If nobody answers within 2 minutes, a quick research run starts, unless today's research limit fills up first.");
  assert.deepStrictEqual(m.more.lines, ['Whichever answer you choose is sent to Sam, and Sam decides what to do next.']);
});

test('the reason is cut at 300 characters; no reason (an older hub) means no Why line; no wait means no wait line', () => {
  const long = CH.headerModel({ agent: 'hazel', reason: 'x'.repeat(400), reasonFrom: 'agent' }, { lookupAgent: lookup });
  assert.strictEqual(long.why.length, "Hazel's reason: ".length + 300);   // changed on purpose (confirm-card polish P4)
  const old = CH.headerModel({ agent: 'hazel', questions: [{ question: 'q' }] }, { lookupAgent: lookup });
  assert.strictEqual(old.why, '');
  assert.strictEqual(old.waitLine, '');
  assert.strictEqual(old.askingLine, 'Hazel is asking', 'the page\'s own lookup names the agent');
  assert.strictEqual(old.icon, '🦉');
  const unknown = CH.headerModel({ agent: 'owner-bot' }, {});
  assert.strictEqual(unknown.askingLine, 'Owner-bot is asking');
  assert.strictEqual(unknown.icon, '🤖');
  assert.strictEqual(CH.headerModel({}, {}).askingLine, 'An agent is asking');
});

test('change card: restart lines (maestro, agent-session, none), the setting\'s help, Confirm with the new value, undo in the record\'s home', () => {
  const card = (change) => ({ agent: 'hazel', agentDisplay: 'Hazel', kind: 'change_setting', reason: 'Sam needs Docker access.', reasonFrom: 'agent', waitSeconds: 600, fixed: true, change,
    questions: [{ question: 'Change this setting?', options: [{ label: 'Confirm' }, { label: 'Cancel' }] }] });
  const box = CH.headerModel(card({ name: 'Keep this agent in a box', agent: 'sam', before: true, after: false, meaning: 'Sam works directly on your computer', recordId: 'OPT-0053', restartKind: 'agent-session' }), { lookupAgent: lookup });
  // changed on purpose (confirm card design pass P2): "current conversation", no "session"
  assert.strictEqual(box.restartLine, "Restarts Sam's current conversation (not your whole Maestro).", 'the changed agent\'s session');
  assert.deepStrictEqual(box.more.sections.map((s) => s.title), ['What it does', 'When to change it', 'Risk', 'Default']);
  // changed on purpose (confirm-card polish P5): the Default text starts with a capital letter
  assert.strictEqual(box.more.sections[3].text, 'Follow the family default.');
  // changed on purpose (confirm-card polish P2): the buttons say "Yes, change it" / "No, leave it" (the answer sent stays Confirm / Cancel)
  assert.strictEqual(box.more.confirmLine, 'If you press Yes, change it: Keep this agent in a box changes to off (Sam works directly on your computer).');
  assert.strictEqual(box.more.cancelLine, 'If you press No, leave it: nothing changes.');
  assert.strictEqual(box.more.undoLine, 'You can change it back later in Agent card > Access.');
  const maestro = CH.headerModel(card({ name: 'Port', before: 1, after: 2, restart: true, restartKind: 'maestro', recordId: 'OPT-9999' }), { lookupAgent: lookup });
  assert.strictEqual(maestro.restartLine, 'Takes effect after your Maestro restarts.');
  assert.deepStrictEqual(maestro.more.sections, [], 'no record: no help sections');
  assert.strictEqual(maestro.more.undoLine, 'You can change it back later in Settings.');
  assert.strictEqual(CH.headerModel(card({ name: 'Port', before: 1, after: 2, restart: true }), {}).restartLine, 'Takes effect after your Maestro restarts.', 'an older hub: restart true');
  assert.strictEqual(CH.headerModel(card({ name: 'Theme', before: 'dark', after: 'light' }), {}).restartLine, '');
  // records passed in (a Map) win over the settings help's own
  const own = CH.headerModel(card({ name: 'x', before: 1, after: 2, recordId: 'R1' }), { records: new Map([['R1', { what: 'Own words.' }]]) });
  assert.deepStrictEqual(own.more.sections, [{ title: 'What it does', text: 'Own words.' }]);
});

test('approval: "<Name> wants to ...", "Why this needs you: ...", the wait from expiresAt, denied when nobody answers', () => {
  const ev = { id: 'a1', agent: 'hazel', cls: 'send', summary: 'Email the report to sam@example.com', detail: { reason: 'sending off this machine needs your OK' },
    createdAt: '2026-11-29T12:00:00.000Z', expiresAt: '2026-11-29T12:10:00.000Z' };
  // review r1: the wait counts down to expiresAt from now (pinned here with opts.now)
  const m = CH.headerModel(ev, { approval: true, askingLine: 'Hazel wants to send off this machine', lookupAgent: lookup, now: Date.parse('2026-11-29T12:00:00.000Z') });
  assert.strictEqual(m.askingLine, 'Hazel wants to send off this machine');
  assert.strictEqual(m.why, 'Why this needs you: sending off this machine needs your OK');
  assert.strictEqual(m.waitLine, 'Hazel is waiting for your answer. If nobody answers in 10 minutes, it is denied.');   // changed on purpose (confirm-card polish 2): an approval says "in", by the whole minute
  assert.strictEqual(m.more.confirmLine, 'If you press Approve: Hazel does this one action: Email the report to sam@example.com.');
  assert.strictEqual(m.more.cancelLine, 'If you press Deny: nothing changes.');
  // review r1: a send approval says who the 1-hour grant covers (here no recipient field: "the same recipient or host")
  assert.strictEqual(m.more.undoLine, 'Approve once lets this one action run; it is not remembered. Approve sending outside this computer for 1 hour also lets Hazel send to the same recipient or host for the next hour, and only there.');   // changed on purpose (confirm-card polish 2): the button's own words
  const hub = CH.headerModel({ ...ev, agentDisplay: 'Hazel H', waitSeconds: 600, onNoAnswer: 'denied', reason: 'The send rule says ask.' }, { approval: true, askingLine: 'Hazel H wants to send off this machine', now: Date.parse('2026-11-29T12:05:00.000Z') });
  assert.strictEqual(hub.why, 'Why this needs you: The send rule says ask.');
  assert.strictEqual(hub.waitLine, 'Hazel H is waiting for your answer. If nobody answers in 5 minutes, it is denied.');   // changed on purpose (confirm-card polish 2)
  const plain = CH.headerModel({ id: 'a2', agent: 'sam', cls: 'module' }, { approval: true, lookupAgent: lookup });
  assert.strictEqual(plain.why, "Why this needs you: Sam's action rules say to ask you before this kind of action");
  assert.strictEqual(plain.more.undoLine, 'Approve once lets this one action run; it is not remembered.');
});

test('the shared file sets text only (no markup) and is served and loaded on both pages before app.js / mobile.js', () => {
  const src = read('lib/ui-card-header.js');
  assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML/);
  const { ALIASES, resolve } = require('../lib/static-files.js');
  assert.strictEqual(ALIASES.get('ui-card-header.js'), 'lib/ui-card-header.js');
  assert.ok(resolve('/ui-card-header.js', root));
  for (const [page, js] of [['index.html', 'app.js'], ['mobile.html', 'mobile.js']]) {
    const html = read(page);
    const tag = '<script src="/ui-card-header.js"></script>';
    assert.ok(html.includes(tag), page);
    assert.ok(html.indexOf('<script src="/ui-settings-help.js"></script>') < html.indexOf(tag) && html.indexOf(tag) < html.indexOf(`<script src="${js}">`), `${page}: after the settings help, before ${js}`);
    assert.match(html, /\.cch-more\[hidden\] \{ display: none; \}/, `${page}: the panel stays closed until asked`);
  }
  assert.match(read('index.html'), /html\.mm-simple \.cch-asking/, 'Simple on the desktop page');
  assert.match(read('mobile.html'), /html\.mm-simple \.question \.cch-asking/, 'Simple on the phone page');
  assert.doesNotMatch(read('sw.js'), /ui-card-header/, 'sw.js is not touched');
});

// ── a small DOM for the page runs ───────────────────────────────────────────────────────────────────────────────
class T { constructor(t) { this.data = String(t); this.parentNode = null; } get textContent() { return this.data; } }
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const VOID = new Set(['input', 'br', 'img', 'hr']);
const ent = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
class El {
  constructor(tag, doc) { this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.childNodes = []; this.parentNode = null; this.attrs = {}; this.dataset = {}; this.style = {}; this.ls = {}; this.hidden = false; this.scrollTop = 0; this.value = ''; this.disabled = false; this.offsetHeight = 0; }
  get children() { return this.childNodes.filter((c) => c instanceof El); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (String(v)) this.appendChild(new T(v)); }
  get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  get classList() { const o = this; const list = () => o.className.split(/\s+/).filter(Boolean); return { add: (c) => { if (!list().includes(c)) o.className = [...list(), c].join(' '); }, remove: (c) => { o.className = list().filter((x) => x !== c).join(' '); }, contains: (c) => list().includes(c), toggle: (c, on) => { (on === undefined ? !list().includes(c) : on) ? o.classList.add(c) : o.classList.remove(c); } }; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
  insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(ref), 0, c); return c; }
  removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceWith(n) { const p = this.parentNode; if (!p) return; p.insertBefore(n, this); p.removeChild(this); }
  after(n) { const p = this.parentNode; if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = p; p.childNodes.splice(p.childNodes.indexOf(this) + 1, 0, n); }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] || null : null; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument; }
  addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); }
  click() { const e = { type: 'click', target: this, preventDefault() {}, stopPropagation() {} }; for (const f of this.ls.click || []) f(e); if (typeof this.onclick === 'function') this.onclick(e); }
  focus() {} scrollIntoView(o) { this.scrolledInto = o || {}; } getBoundingClientRect() { return { top: 0 }; }
  all() { return this.children.flatMap((k) => [k, ...k.all()]); }
  matches(sel) { return sel.split(',').some((s) => matchOne(this, s.trim().split(/\s+/).pop())); }
  querySelectorAll(sel) { return this.all().filter((n) => n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) { for (let n = this; n instanceof El; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  set innerHTML(h) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; parseInto(this, String(h)); }
  get innerHTML() { return ''; }
}
function matchOne(n, s) {
  const m = /^([a-zA-Z0-9]*)((?:[.#][\w-]+|\[[^\]]+\]|:first-child)*)$/.exec(s);
  if (!m) return false;
  if (m[1] && n.tagName !== m[1].toUpperCase()) return false;
  for (const p of m[2].match(/[.#][\w-]+|\[[^\]]+\]|:first-child/g) || []) {
    if (p[0] === '.' && !n.classList.contains(p.slice(1))) return false;
    if (p[0] === '#' && n.id !== p.slice(1)) return false;
    if (p === ':first-child' && !(n.parentNode && n.parentNode.children[0] === n)) return false;
    if (p[0] === '[') {
      const a = /^\[([\w-]+)(?:\^?="([^"]*)")?\]$/.exec(p); if (!a) return false;
      const v = a[1].startsWith('data-') ? n.dataset[camel(a[1].slice(5))] : n.getAttribute(a[1]);
      if (v == null) return false;
      if (a[2] !== undefined && (p.includes('^=') ? !String(v).startsWith(a[2]) : String(v) !== a[2])) return false;
    }
  }
  return true;
}
function parseInto(host, html) {
  const stack = [host];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g)) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) { if (m[4].trim()) top.appendChild(new T(ent(m[4]))); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) { for (let i = stack.length - 1; i > 0; i--) if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; } continue; }
    const e = new El(tag, host.ownerDocument);
    for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) e.setAttribute(a[1], a[2] === undefined ? '' : ent(a[2]));
    if ('disabled' in e.attrs) e.disabled = true;
    top.appendChild(e);
    if (!VOID.has(tag) && !/\/$/.test(m[3])) stack.push(e);
  }
}
function makeDoc() {
  const doc = new El('#document', null); doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.body = doc.appendChild(new El('body', doc));
  doc.getElementById = (id) => doc.all().find((n) => n.id === id) || null;
  return doc;
}
const escHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── desktop (app.js) ────────────────────────────────────────────────────────────────────────────────────────────
const app = read('app.js');
function desktop() {
  const doc = makeDoc();
  const fetches = [], timers = [], switched = [];
  const chats = { 'chat-1': { id: 'chat-1', agent: 'hazel', display: 'Hazel', icon: '🦉', isGroup: false } };
  const msgs = doc.body.appendChild(doc.createElement('div')); msgs.id = 'messages-chat-1';
  const ctx = vm.createContext({
    document: doc, window: { hubCardHeader: CH, hubSettingsHelp: H }, shownQuestions: new Set(), escapeHtmlSafe: escHtml, esc: escHtml,
    questionNotices: new Map(), questionOverlays: {}, questionChecklistOf: () => null, questionChecklistHtml: () => '', retireQuestionNotices() {},
    askResponseBody: (id, answers, agent) => JSON.stringify({ request_id: id, answers, agent }), chats,
    appendSystemNotice: (chatId, text) => { const c = doc.getElementById(`messages-${chatId}`); if (!c) return null; const d = doc.createElement('div'); d.className = 'system-notice'; d.textContent = text; c.appendChild(d); return d; },
    AGENTS: [{ name: 'hazel', display: 'Hazel', icon: '🦉' }, { name: 'sam', display: 'Sam', icon: '🐢' }],
    findSoloChat: (n) => Object.values(chats).find((c) => c.agent === n) || null, switchToChat: (id) => switched.push(id), bgOpenChat: (n) => { chats['chat-2'] = { id: 'chat-2', agent: n }; switched.push('chat-2'); },
    fetch: async (url, o) => { fetches.push([url, o]); return { ok: true, status: 200, json: async () => ({}) }; },
    navigator: { platform: 'Linux' }, Option: function Option() {}, setTimeout: (f) => { timers.push(f); return timers.length; }, setInterval: () => 1,
    isHubAdmin: () => true, capName: (s) => s.charAt(0).toUpperCase() + s.slice(1), paintApprovalCountdowns() {}, answerApproval() {},
    console, Promise, String, Array, Map, Set, JSON, Object, Number, Date, Math, RegExp,
  });
  vm.runInContext(app.slice(app.indexOf('function showQuestionModal('), app.indexOf('// A question asked during a reply')) + '\nthis.show = showQuestionModal;', ctx);
  vm.runInContext(app.slice(app.indexOf('function approvalKindOf('), app.indexOf('function removeApproval(')) + '\nthis.upsert = upsertApproval; this.approvals = approvals;', ctx);
  return { doc, ctx, fetches, timers, switched, msgs };
}
const ASK = { request_id: 'r1', agent: 'hazel', agentDisplay: 'Hazel', agentIcon: '🦉', kind: 'ask_user', reason: 'I need to know which report to send.', reasonFrom: 'agent', waitSeconds: 600, onNoAnswer: 'nothing',
  questions: [{ question: 'Which report?', options: [{ label: 'The short one' }, { label: 'The long one' }] }] };
const CHANGE = { request_id: 'r2', agent: 'hazel', agentDisplay: 'Hazel', kind: 'change_setting', reason: 'Sam needs Docker.', reasonFrom: 'agent', waitSeconds: 600, fixed: true,
  change: { name: 'Keep this agent in a box', agent: 'sam', before: true, after: false, recordId: 'OPT-0053', restartKind: 'agent-session', restart: false },
  questions: [{ question: 'Turn off the box for Sam?', options: [{ label: 'Confirm' }, { label: 'Cancel' }] }] };
const texts = (root, sel) => root.querySelectorAll(sel).map((n) => n.textContent);

test('desktop ask_user card: the header goes first, the old heading is gone, the title then the wait line and What is this?', () => {
  assert.ok(!app.includes('Agent needs your input'), 'the generic heading is gone from app.js');
  assert.ok(!/<h3>Confirm a change<\/h3>/.test(app), 'and the change card\'s heading');
  const d = desktop();
  d.ctx.show(ASK, 'chat-1');
  const modal = d.doc.querySelector('.question-modal');
  assert.ok(modal && !modal.querySelector('h3'), 'no heading');
  // changed on purpose (P3): the card's body scrolls in .question-scroll, the answer buttons sit outside it; (P1) the title is the bold question
  assert.deepStrictEqual(modal.children.map((c) => c.className), ['question-scroll', 'question-actions']);
  const kids = modal.querySelector('.question-scroll').children.map((c) => c.className);
  assert.deepStrictEqual(kids.slice(0, 3), ['cch-top', 'question-text cch-question', 'cch-bottom']);
  assert.deepStrictEqual(texts(modal, '.cch-asking'), ['Hazel is asking']);
  assert.deepStrictEqual(texts(modal, '.cch-icon'), ['🦉']);
  assert.deepStrictEqual(texts(modal, '.cch-why'), ["Hazel's reason: I need to know which report to send."]);   // changed on purpose (confirm-card polish P4)
  assert.deepStrictEqual(texts(modal, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.']);
  const btn = modal.querySelector('.cch-more-btn');
  assert.strictEqual(btn.tagName, 'BUTTON'); assert.strictEqual(btn.getAttribute('type'), 'button'); assert.strictEqual(btn.textContent, 'What is this?');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(d.doc.getElementById(btn.getAttribute('aria-controls')).hidden, true);
});

test('desktop: What is this? opens the panel in place, does not answer and does not close the card', () => {
  const d = desktop();
  d.ctx.show(ASK, 'chat-1');
  const overlay = d.doc.querySelector('.question-overlay');
  const btn = overlay.querySelector('.cch-more-btn');
  btn.click();
  const panel = overlay.querySelector('.cch-more');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(panel.hidden, false);
  // review r1: an ask_user card gets no guessed per-button lines, only where the answer goes
  assert.deepStrictEqual(texts(panel, '.cch-line'), ['Whichever answer you choose is sent to Hazel, and Hazel decides what to do next.']);   // review r2: no undo promise on an agent question
  assert.deepStrictEqual(texts(panel, '.cch-where'), ['Show where I was asked']);
  assert.strictEqual(d.fetches.length, 0, 'no answer sent');
  assert.ok(overlay.isConnected && d.ctx.questionOverlays.r1 === overlay, 'the card is still open');
  btn.click();
  assert.strictEqual(panel.hidden, true); assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
});

test('desktop: Show where I was asked scrolls to the ❓ line of that request and flashes it, without answering', () => {
  const d = desktop();
  d.ctx.show(ASK, 'chat-1');
  const notice = d.msgs.querySelector('.system-notice');
  assert.strictEqual(notice.dataset.requestId, 'r1', 'the ❓ line is tagged with its request id');
  const overlay = d.doc.querySelector('.question-overlay');
  overlay.querySelector('.cch-more-btn').click();
  overlay.querySelector('.cch-where').click();
  assert.ok(notice.scrolledInto && notice.classList.contains('cch-flash'), 'scrolled into view and lit');
  assert.deepStrictEqual(d.switched, ['chat-1'], 'its chat comes forward');
  assert.ok(overlay.classList.contains('cch-peek'), 'the card fades for a moment so the line shows');
  assert.strictEqual(d.fetches.length, 0, 'nothing answered');
  assert.ok(overlay.isConnected, 'the card stays');
  // a question whose chat is not open: the agent's chat is opened first
  const d2 = desktop();
  d2.ctx.show({ ...ASK, request_id: 'r9', agent: 'sam', agentDisplay: 'Sam' }, null);
  const o2 = d2.doc.querySelector('.question-overlay');
  o2.querySelector('.cch-more-btn').click(); o2.querySelector('.cch-where').click();
  assert.deepStrictEqual(d2.switched, ['chat-2', 'chat-2']);
  assert.strictEqual(d2.fetches.length, 0);
});

test('desktop change card: header, rows with the agent-session restart line, the setting\'s help in What is this?, Confirm still answers', () => {
  const d = desktop();
  d.ctx.show(CHANGE, 'chat-1');
  const modal = d.doc.querySelector('.question-modal');
  assert.ok(modal.classList.contains('question-fixed') && !modal.querySelector('h3'));
  // changed on purpose (P1, P3): the body in .question-scroll (header, bold question, Why, wait), Cancel/Confirm outside it
  assert.deepStrictEqual(modal.children.map((c) => c.className), ['question-scroll', 'question-actions']);
  assert.deepStrictEqual(modal.querySelector('.question-scroll').children.map((c) => c.className).slice(0, 3), ['cch-top', 'question-text cch-question', 'cch-bottom']);
  assert.deepStrictEqual(texts(modal, '.cch-asking'), ['Hazel is asking']);
  assert.deepStrictEqual(texts(modal, '.question-row-note'), ["Restarts Sam's current conversation (not your whole Maestro)."]);
  assert.ok(!texts(modal, 'dd').some((t) => /Needs a restart/.test(t)));
  modal.querySelector('.cch-more-btn').click();
  const panel = modal.querySelector('.cch-more');
  // changed on purpose (confirm-card polish P5): "When to change it" and "Default" sit behind "More about this setting" (after Risk)
  assert.deepStrictEqual(texts(panel, '.cch-more-h'), ['What it does', 'Risk', 'When to change it', 'Default']);
  // changed on purpose (confirm-card polish P2): the button words
  assert.deepStrictEqual(texts(panel, '.cch-line'), ['If you press Yes, change it: Keep this agent in a box changes to off.', 'If you press No, leave it: nothing changes.', 'You can change it back later in Agent card > Access.']);
  assert.strictEqual(d.fetches.length, 0);
  d.doc.getElementById('question-submit').click();
  assert.strictEqual(d.fetches.length, 1, 'Confirm answers as before');
  assert.deepStrictEqual(JSON.parse(d.fetches[0][1].body).answers, { 0: 'Confirm' });
});

test('desktop: a catch-up record without the new fields still gets a header from the page\'s own agent list', () => {
  const d = desktop();
  d.ctx.show({ request_id: 'r5', questions: [{ question: 'Go on?', options: [{ label: 'Yes' }] }] }, 'chat-1');
  const modal = d.doc.querySelector('.question-modal');
  assert.deepStrictEqual(texts(modal, '.cch-asking'), ['Hazel is asking'], 'the chat\'s agent');
  assert.deepStrictEqual(texts(modal, '.cch-why'), []);
  assert.deepStrictEqual(texts(modal, '.cch-wait'), []);
});

test('desktop approval card: the same header (icon, "<Name> wants to ...", Why this needs you, wait), What is this? does not answer', () => {
  const d = desktop();
  d.ctx.upsert({ id: 'a1', agent: 'hazel', agentDisplay: 'Hazel', agentIcon: '🦉', cls: 'send', summary: 'Email the report', detail: { reason: 'sending needs your OK' }, waitSeconds: 600, onNoAnswer: 'denied', expiresAt: new Date(Date.now() + 605000).toISOString() });   // 5 s over: whole minutes round down
  const card = d.doc.querySelector('.approval-card');
  assert.ok(!card.querySelector('.approval-head'), 'the old head is replaced');
  assert.deepStrictEqual(card.children.map((c) => c.className).slice(0, 3), ['cch-top', 'approval-summary', 'cch-bottom']);
  assert.deepStrictEqual(texts(card, '.cch-asking'), ['Hazel wants to send something outside this computer']);   // changed on purpose (confirm-card polish 2)
  assert.deepStrictEqual(texts(card, '.cch-icon'), ['🦉']);
  assert.deepStrictEqual(texts(card, '.cch-why'), ['Why this needs you: sending needs your OK']);
  assert.deepStrictEqual(texts(card, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers in 10 minutes, it is denied.']);   // changed on purpose (confirm-card polish 2)
  card.querySelector('.cch-more-btn').click();
  assert.ok(texts(card, '.cch-line').includes('If you press Deny: nothing changes.'));
  card.querySelector('.cch-where').click();
  assert.strictEqual(d.fetches.length, 0, 'not answered');
  assert.ok(card.isConnected && d.ctx.approvals.has('a1'), 'still waiting');
});

// ── phone (mobile.js) ───────────────────────────────────────────────────────────────────────────────────────────
const mob = read('mobile.js');
function phone(open = 'hazel') {
  const doc = makeDoc();
  const calls = [], navs = [];
  const messages = doc.body.appendChild(doc.createElement('div')); messages.id = 'messages';
  const scroll = doc.body.appendChild(doc.createElement('div')); scroll.id = 'chat-scroll';
  const ctx = vm.createContext({
    document: doc, window: { hubCardHeader: CH, hubSettingsHelp: H }, shownQuestions: new Set(), questionBoxes: new Map(), questionTexts: new Map(), voiceHintSync() {},
    api: async (url, o) => { calls.push([url, o]); return { ok: true, status: 200, json: async () => ({}) }; }, toast() {}, esc: escHtml, $: (id) => doc.getElementById(id), stick: true,
    chatEl: () => messages, scrollChat() {}, retireSoon() {}, Option: function Option() {}, current: open,
    agentByName: (n) => ({ hazel: { name: 'hazel', display: 'Hazel', icon: '🦉' }, sam: { name: 'sam', display: 'Sam', icon: '🐢' } })[n] || null,
    displayName: (n) => (n === 'hazel' ? 'Hazel' : n), chatOpenFor: (a) => a === ctx.current, navigate: (s, a) => { navs.push([s, a]); ctx.current = a; },
    // the short wait for a chat to open runs; the flash stays lit
    setTimeout: (f, ms) => { if (ms < 1000) f(); return 1; }, console, Promise, String, Array, Map, Set, JSON, Object, Number, Date, Math, RegExp,
  });
  vm.runInContext(mob.slice(mob.indexOf('function showQuestion(data, onAnswered) {'), mob.indexOf('// ── Action approvals')) + '\nthis.show = showQuestion;', ctx);
  vm.runInContext(mob.slice(mob.indexOf('function approvalKindOf('), mob.indexOf('async function answerApproval(')).replace(/^function paintApprovals[\s\S]*?\n\}\n/m, '') + '\nthis.render = renderApprovalSheet;', ctx);
  return { doc, ctx, calls, navs, messages };
}

test('phone ask_user box: the header first, then the title, the wait line and What is this?; the panel opens without answering', () => {
  const p = phone();
  p.ctx.show(ASK);
  const box = p.messages.querySelector('.question');
  assert.deepStrictEqual(box.children.map((c) => c.className).slice(0, 3), ['cch-top', 'qt cch-question', 'cch-bottom']);   // (P1: the bold question)
  assert.deepStrictEqual(texts(box, '.cch-asking'), ['Hazel is asking']);
  assert.deepStrictEqual(texts(box, '.cch-why'), ["Hazel's reason: I need to know which report to send."]);   // changed on purpose (confirm-card polish P4)
  assert.deepStrictEqual(texts(box, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.']);
  const btn = box.querySelector('.cch-more-btn');
  btn.click();
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(box.querySelector('.cch-more').hidden, false);
  assert.strictEqual(p.calls.length, 0, 'no answer sent');
  assert.ok(box.isConnected && p.ctx.questionBoxes.get('r1') === box, 'the box is still open');
});

test('phone: Show where I was asked scrolls the box into view and flashes it (opening the chat first when another is showing)', () => {
  const p = phone();
  p.ctx.show(ASK);
  const box = p.messages.querySelector('.question');
  box.querySelector('.cch-more-btn').click();
  box.querySelector('.cch-where').click();
  return new Promise((r) => setImmediate(r)).then(() => {
    assert.ok(box.scrolledInto && box.classList.contains('cch-flash'));
    assert.deepStrictEqual(p.navs, [], 'already in that chat');
    assert.strictEqual(p.calls.length, 0, 'nothing answered');
    // another chat showing: Hazel's chat opens first
    p.ctx.current = 'sam';
    box.querySelector('.cch-where').click();
    return new Promise((r) => setImmediate(r));
  }).then(() => { assert.deepStrictEqual(p.navs, [['chat', 'hazel']]); assert.strictEqual(p.calls.length, 0); });
});

test('phone change box: header, the restart row names what restarts, the help in What is this?, Confirm still answers', () => {
  const p = phone();
  p.ctx.show(CHANGE);
  const box = p.messages.querySelector('.question');
  assert.deepStrictEqual(box.children.map((c) => c.className).slice(0, 3), ['cch-top', 'qt cch-question', 'cch-bottom']);
  assert.deepStrictEqual(texts(box, '.qrow-note'), ["Restarts Sam's current conversation (not your whole Maestro)."]);
  box.querySelector('.cch-more-btn').click();
  assert.deepStrictEqual(texts(box, '.cch-more-h'), ['What it does', 'Risk', 'When to change it', 'Default']);   // changed on purpose (confirm-card polish P5)
  assert.strictEqual(p.calls.length, 0);
  box.querySelector('.qsubmit').click();
  assert.strictEqual(p.calls.length, 1);
  assert.deepStrictEqual(JSON.parse(p.calls[0][1].body).answers, { 0: 'Confirm' });
});

test('phone: a question from the stream without agent fields is named after the open chat', () => {
  const p = phone();
  p.ctx.show({ request_id: 'r7', questions: [{ question: 'Go on?', options: [{ label: 'Yes' }] }] });
  assert.deepStrictEqual(texts(p.messages, '.cch-asking'), ['Hazel is asking']);
  assert.deepStrictEqual(texts(p.messages, '.cch-icon'), ['🦉']);
});

test('phone approval sheet: the same header in the head row; What is this? and Show where do not answer', () => {
  const p = phone('sam');
  const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
  // review r1: the wait line counts down from now, so the card expires 5 minutes from now (fixed dates would be in the past)
  p.ctx.render(sheet, { id: 'a1', agent: 'hazel', cls: 'write_outside', summary: 'Write /tmp/x', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 305000).toISOString() }, 0);   // 5 s over: whole minutes round down
  const head = sheet.querySelector('.ah');
  assert.deepStrictEqual(head.children.map((c) => c.className), ['cch-top', 'acount'], 'the agent\'s icon replaces the lock; +N more stays');
  assert.deepStrictEqual(texts(sheet, '.cch-asking'), ['Hazel wants to write outside its folders']);
  assert.deepStrictEqual(texts(sheet, '.cch-why'), ["Why this needs you: Hazel's action rules say to ask you before this kind of action"]);
  assert.deepStrictEqual(texts(sheet, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers in 5 minutes, it is denied.']);   // changed on purpose (confirm-card polish 2)
  sheet.querySelector('.cch-more-btn').click();
  sheet.querySelector('.cch-where').click();
  return new Promise((r) => setImmediate(r)).then(() => {
    assert.deepStrictEqual(p.navs, [['chat', 'hazel']], 'the agent\'s chat opens');
    assert.strictEqual(p.calls.length, 0, 'not answered');
  });
});

test('source: both pages mount the header on every question path and on approvals; the restart row gets the name', () => {
  const dq = app.slice(app.indexOf('function showQuestionModal('), app.indexOf('function askFromStream('));
  assert.strictEqual((dq.match(/questionHeaderMount\(overlay\.querySelector\('\.question-modal'\), data, chatId\)/g) || []).length, 3, 'desktop: the change card, the choices-only card and every other card');   // changed on purpose (confirm-card polish P1)
  const mq = mob.slice(mob.indexOf('function showQuestion(data, onAnswered) {'), mob.indexOf('// ── Who is asking and why'));
  assert.strictEqual((mq.match(/questionHeaderMount\(box, data\)/g) || []).length, 3, 'phone: the change box, the choices-only box and every other box');   // changed on purpose (confirm-card polish P1)
  assert.match(app, /approvalHeaderMount\(card, ev\)/);
  assert.match(mob, /approvalHeaderMount\(sheet, ev\)/);
});

// ── review round 1 ──────────────────────────────────────────────────────────────────────────────────────────────
// 1. No guessed consequences: per-button lines only on the hub's own confirm cards.
test('r1: the hub\'s own confirm cards: the first option is the action, every other option changes nothing', () => {
  const opts = [{ label: 'Turn it on' }, { label: 'Not now' }, { label: 'Ask me later' }];
  for (const kind of ['change_setting', 'local_model', 'connector_access', 'behaviour_change', 'model_offer', 'team_set', 'halt']) {
    const m = CH.headerModel({ agent: 'hazel', kind, questions: [{ question: 'Go?', options: opts }] }, { lookupAgent: lookup });
    assert.deepStrictEqual(m.more.lines, ['If you press Turn it on: Hazel goes ahead with it.', 'If you press Not now: nothing changes.', 'If you press Ask me later: nothing changes.'], kind);
    assert.strictEqual(m.more.undoLine, 'You can ask Hazel to undo it.', kind);
  }
  // the hub wrote the option's description on its own card: it is the action's words
  const desc = CH.headerModel({ agent: 'sam', kind: 'local_model', questions: [{ question: 'Download?', options: [{ label: 'Download', description: 'the model is downloaded to this computer' }, { label: 'Keep it as is' }] }] }, { lookupAgent: lookup });
  assert.deepStrictEqual(desc.more.lines, ['If you press Download: the model is downloaded to this computer.', 'If you press Keep it as is: nothing changes.']);
  // a change card: the first option is the action with the new value, even when it is not labelled Confirm
  const ch = CH.headerModel({ agent: 'hazel', kind: 'change_setting', fixed: true, change: { name: 'Theme', before: 'dark', after: 'light' }, questions: [{ question: 'Change?', options: [{ label: 'Yes, change it' }, { label: 'No' }] }] }, { lookupAgent: lookup });
  // changed on purpose (confirm-card polish P2): a change card's two buttons say the hub's words (here the defaults), whatever the options are called
  assert.deepStrictEqual(ch.more.lines, ['If you press Yes, change it: Theme changes to light.', 'If you press No, leave it: nothing changes.']);
});

test('addon_setup is a hub confirm kind: card-reason KINDS, HUB_CONFIRM, the button lines and choicesOnly', () => {
  assert.ok(require('../lib/card-reason.js').KINDS.includes('addon_setup'), 'card-reason KINDS');
  assert.ok(CH.HUB_CONFIRM.has('addon_setup'), 'HUB_CONFIRM');
  const opts = [{ label: 'Set it up' }, { label: 'Not now' }];
  const m = CH.headerModel({ agent: 'hazel', kind: 'addon_setup', questions: [{ question: 'Set up this add-on?', options: opts }] }, { lookupAgent: lookup });
  assert.deepStrictEqual(m.more.lines, ['If you press Set it up: Hazel goes ahead with it.', 'If you press Not now: nothing changes.']);
  assert.strictEqual(m.more.undoLine, 'You can ask Hazel to undo it.');
  assert.strictEqual(CH.choicesOnly({ kind: 'addon_setup', questions: [{ question: 'q', options: [{ label: 'Set it up' }, { label: 'Not now' }] }] }), true, 'one tap on one of its options');
});

test('r1: ask_user, team_plan, deep_research and unknown kinds get one line, never a guessed button line', () => {
  const opts = [{ label: 'Send it', description: 'I email it now' }, { label: 'Cancel' }, { label: 'Stop' }];
  for (const kind of ['ask_user', 'team_plan', 'something_new', undefined]) {
    const m = CH.headerModel({ agent: 'hazel', kind, questions: [{ question: 'Go?', options: opts }] }, { lookupAgent: lookup });
    assert.deepStrictEqual(m.more.lines, ['Whichever answer you choose is sent to Hazel, and Hazel decides what to do next.'], String(kind));
    assert.strictEqual(m.more.cancelLine, '', `${kind}: "Cancel" is not taken to mean nothing changes`);
    assert.strictEqual(m.more.undoLine, '', 'review r2: no undo promise on an agent question');
  }
  // review r2: a bracketed IPv6 host stays whole
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: 'hazel|send|[2001:db8::1]' }), '[2001:db8::1]');
  // the research card keeps the option descriptions the hub wrote
  const r = CH.headerModel({ agent: 'sam', kind: 'deep_research', reasonFrom: 'hub', questions: [{ question: 'Research?', options: [{ label: 'Quick', description: 'A quick run, about a minute' }, { label: 'Thorough', description: 'A long run with sources' }, { label: 'No research' }] }] }, { lookupAgent: lookup });
  assert.deepStrictEqual(r.more.lines, ['If you press Quick: A quick run, about a minute.', 'If you press Thorough: A long run with sources.', 'Whichever answer you choose is sent to Sam, and Sam decides what to do next.']);
  assert.doesNotMatch(read('lib/ui-card-header.js'), /CANCEL_LIKE/, 'the guess list is gone');
});

// 2. The wait counts from when the card was asked, and the page re-renders it once a minute.
test('r1: the wait line says the time left from askedAt (minutes rounded up above 2 minutes, else seconds), then "Time is almost up"', () => {
  const T = Date.parse('2026-11-29T12:00:00.000Z');
  const card = { agent: 'hazel', kind: 'ask_user', waitSeconds: 600, askedAt: new Date(T).toISOString(), onNoAnswer: 'nothing' };
  const at = (ms, c = card) => CH.headerModel(c, { lookupAgent: lookup, now: T + ms }).waitLine;
  assert.strictEqual(at(0), 'Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.');
  assert.strictEqual(at(4 * 60000 + 10000), 'Hazel is waiting for your answer. If nobody answers within 6 minutes, nothing changes and Hazel is told.', '5 min 50 s left: 6 minutes');
  assert.strictEqual(at(7 * 60000 + 30000), 'Hazel is waiting for your answer. If nobody answers within 3 minutes, nothing changes and Hazel is told.', '2 min 30 s left: 3 minutes');
  assert.strictEqual(at(9 * 60000 + 15000), 'Hazel is waiting for your answer. If nobody answers within 45 seconds, nothing changes and Hazel is told.');
  assert.strictEqual(at(10 * 60000), 'Hazel is waiting for your answer. Time is almost up: if nobody answers now, nothing changes and Hazel is told.');
  assert.strictEqual(at(11 * 60000), 'Hazel is waiting for your answer. Time is almost up: if nobody answers now, nothing changes and Hazel is told.');
  const research = { ...card, kind: 'deep_research', onNoAnswer: 'quick-research', waitSeconds: 120 };
  // changed on purpose (review r1): the hub checks the limit again when it starts the run, so the line names that exception
  assert.strictEqual(at(30000, research), "Hazel is waiting for your answer. If nobody answers within 90 seconds, a quick research run starts, unless today's research limit fills up first.");
  assert.strictEqual(at(200000, research), "Hazel is waiting for your answer. Time is almost up: if nobody answers now, a quick research run starts, unless today's research limit fills up first.");
  // no askedAt: the full wait, as before
  const { askedAt, ...noAsked } = card; void askedAt;
  assert.strictEqual(at(9 * 60000, noAsked), 'Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.');
  // an approval: expiresAt - now
  const ap = { id: 'a9', agent: 'hazel', cls: 'admin', expiresAt: new Date(T + 100000).toISOString(), waitSeconds: 600 };
  // changed on purpose (confirm-card polish 2): an approval counts down by the whole minute, rounded down; "in", not "within"
  const apWait = (ms) => CH.headerModel(ap, { approval: true, lookupAgent: lookup, now: T + ms }).waitLine;
  assert.strictEqual(apWait(0), 'Hazel is waiting for your answer. If nobody answers in 1 minute, it is denied.');
  assert.strictEqual(apWait(41000), 'Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.');
  assert.strictEqual(apWait(99000), 'Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.');
  assert.strictEqual(CH.headerModel({ ...ap, expiresAt: new Date(T + 3599500).toISOString() }, { approval: true, lookupAgent: lookup, now: T }).waitLine, 'Hazel is waiting for your answer. If nobody answers in 59 minutes, it is denied.');
  assert.strictEqual(CH.headerModel({ ...ap, expiresAt: new Date(T + 119000).toISOString() }, { approval: true, lookupAgent: lookup, now: T }).waitLine, 'Hazel is waiting for your answer. If nobody answers in 1 minute, it is denied.');
  assert.strictEqual(CH.headerModel({ ...ap, expiresAt: new Date(T + 120000).toISOString() }, { approval: true, lookupAgent: lookup, now: T }).waitLine, 'Hazel is waiting for your answer. If nobody answers in 2 minutes, it is denied.');
  assert.strictEqual(apWait(100000), 'Hazel is waiting for your answer. Time is almost up: if nobody answers now, it is denied.');
  assert.strictEqual(CH.remainingWords(121), '3 minutes');
  assert.strictEqual(CH.remainingWords(120), '2 minutes', 'never "120 seconds"');
  assert.strictEqual(CH.remainingWords(119.2), '2 minutes', 'never "120 seconds"');
  assert.strictEqual(CH.remainingWords(119), '119 seconds');
  assert.strictEqual(CH.remainingWords(0), '');
});

// The pages' timers: the minute interval is caught, Date.now moves forward, the tick runs.
function withClock(ctx) {
  const ticks = [], cleared = [], intervals = [];
  // the wait line's own interval: once a minute on a question card, each second on an approval (the pages' own paint loops are not it)
  ctx.setInterval = (f, ms) => { if (ms === 60000 || (ms === 1000 && f.name !== 'paintApprovalCountdowns' && f.name !== 'paintApprovals')) { ticks.push(f); intervals.push(ms); return 'tick-' + ticks.length; } return 'other'; };
  ctx.clearInterval = (id) => cleared.push(id);
  return { ticks, cleared, intervals };
}
function later(ms, fn) { const real = Date.now; Date.now = () => real() + ms; try { fn(); } finally { Date.now = real; } }

test('r1: desktop: the question card and the approval card re-render their wait line once a minute, and stop when the card goes', () => {
  const d = desktop();
  const clock = withClock(d.ctx);
  d.ctx.show({ ...ASK, askedAt: new Date().toISOString() }, 'chat-1');
  const overlay = d.doc.querySelector('.question-overlay');
  assert.strictEqual(clock.ticks.length, 1, 'one interval for the card');
  assert.deepStrictEqual(texts(overlay, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.']);
  later(4 * 60000, () => clock.ticks[0]());
  assert.deepStrictEqual(texts(overlay, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers within 6 minutes, nothing changes and Hazel is told.']);
  later(11 * 60000, () => clock.ticks[0]());
  assert.deepStrictEqual(texts(overlay, '.cch-wait'), ['Hazel is waiting for your answer. Time is almost up: if nobody answers now, nothing changes and Hazel is told.']);
  assert.strictEqual(d.fetches.length, 0, 'a tick never answers');
  overlay.remove();
  clock.ticks[0]();
  assert.deepStrictEqual(clock.cleared, ['tick-1'], 'the card is gone: its interval is cleared');

  d.ctx.upsert({ id: 'a1', agent: 'hazel', agentDisplay: 'Hazel', cls: 'admin', summary: 'x', expiresAt: new Date(Date.now() + 605000).toISOString() });
  const card = d.doc.querySelector('.approval-card');
  assert.strictEqual(clock.ticks.length, 2);
  later(5 * 60000, () => clock.ticks[1]());
  assert.deepStrictEqual(texts(card, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers in 5 minutes, it is denied.']);   // changed on purpose (confirm-card polish 2)
  card.remove();
  clock.ticks[1]();
  assert.deepStrictEqual(clock.cleared, ['tick-1', 'tick-2']);
  assert.match(app, /CH\.keepWaitFresh\(parts, remodel, cardHeaderTimers\(\)\)/);   // the question card: by the minute
  assert.match(app, /CH\.keepWaitFresh\(parts, remodel, \{ \.\.\.cardHeaderTimers\(\), tickMs: 1000 \}\)/);   // the approval card: each second
  assert.deepStrictEqual(clock.intervals, [60000, 1000], 'the approval wait line ticks each second');
});

test('r2: an approval says "in less than a minute" as soon as under 60 s remain (fake clock, both pages); a question card still ticks by the minute', () => {
  const sec = 'Hazel is waiting for your answer. If nobody answers in 1 minute, it is denied.';
  const under = 'Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.';
  const expiresAt = new Date(Date.now() + 90000).toISOString();   // 1 min 30 s from now
  const d = desktop();
  const dc = withClock(d.ctx);
  d.ctx.upsert({ id: 'a2', agent: 'hazel', agentDisplay: 'Hazel', cls: 'admin', summary: 'x', expiresAt });
  const card = d.doc.querySelector('.approval-card');
  assert.deepStrictEqual(dc.intervals, [1000]);
  assert.deepStrictEqual(texts(card, '.cch-wait'), [sec]);
  later(29000, () => dc.ticks[0]());   // 61 s left
  assert.deepStrictEqual(texts(card, '.cch-wait'), [sec]);
  later(31000, () => dc.ticks[0]());   // 59 s left: the very next second says it
  assert.deepStrictEqual(texts(card, '.cch-wait'), [under]);
  const p = phone();
  const pc = withClock(p.ctx);
  p.ctx.approvals = new Map([['a2', { id: 'a2' }]]);
  const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
  p.ctx.render(sheet, { id: 'a2', agent: 'hazel', cls: 'admin', summary: 'x', expiresAt }, 0);
  assert.deepStrictEqual(pc.intervals, [1000]);
  later(31000, () => pc.ticks[0]());
  assert.deepStrictEqual(texts(sheet, '.cch-wait'), [under]);
});

test('r2: the admin approval says what it covers: the button, and one plain scope sentence in What is this?, on both pages', () => {
  const scope = "Admin actions are changes to your Maestro's own data, to other agents' files and to system files on this computer.";
  assert.strictEqual(CH.approvalKind('admin').button, 'Approve its admin actions for 1 hour');
  const m = CH.headerModel({ id: 'x', agent: 'hazel', cls: 'admin' }, { approval: true });
  assert.strictEqual(m.more.undoLine, 'Approve once lets this one action run; it is not remembered. Approve its admin actions for 1 hour also lets Hazel do this kind of action for the next hour. ' + scope);
  assert.ok(!/Maestro's data for 1 hour/.test(JSON.stringify(CH.APPROVAL_KINDS)));
  assert.ok(!CH.headerModel({ id: 'y', agent: 'hazel', cls: 'money' }, { approval: true }).more.undoLine.includes('Admin actions'));
});

test('r1: phone: the question box and the approval sheet re-render their wait line once a minute, and stop when the card goes', () => {
  const p = phone();
  const clock = withClock(p.ctx);
  p.ctx.show({ ...ASK, askedAt: new Date().toISOString() });
  const box = p.messages.querySelector('.question');
  assert.strictEqual(clock.ticks.length, 1);
  later(8 * 60000, () => clock.ticks[0]());
  assert.deepStrictEqual(texts(box, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers within 2 minutes, nothing changes and Hazel is told.']);   // changed on purpose (confirm-card polish 2): never "120 seconds"
  box.remove();
  clock.ticks[0]();
  assert.deepStrictEqual(clock.cleared, ['tick-1']);

  p.ctx.approvals = new Map([['a1', { id: 'a1' }]]);   // the page's pending list (declared above the sliced part)
  const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
  p.ctx.render(sheet, { id: 'a1', agent: 'hazel', cls: 'admin', summary: 'x', expiresAt: new Date(Date.now() + 600000).toISOString() }, 0);
  assert.strictEqual(clock.ticks.length, 2);
  later(9 * 60000 + 30000, () => clock.ticks[1]());
  assert.deepStrictEqual(texts(sheet, '.cch-wait'), ['Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.']);   // changed on purpose (confirm-card polish 2)
  assert.strictEqual(p.calls.length, 0, 'a tick never answers');
  sheet.dataset.id = '';   // answered: the sheet stays in the page, the card is gone
  clock.ticks[1]();
  assert.deepStrictEqual(clock.cleared, ['tick-1', 'tick-2']);
});

// 3. A send approval says who the 1-hour grant covers.
test('r1: sendTarget: the recipient or host of a send approval, from detail or the allowKey; unknown is ""', () => {
  assert.strictEqual(CH.sendTarget({ cls: 'send', detail: { channel: 'email', to: 'sam@example.com' } }), 'sam@example.com');
  assert.strictEqual(CH.sendTarget({ cls: 'send', detail: { host: 'api.example.com' } }), 'api.example.com');
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: 'hazel|send|telegram:12345' }), '12345');
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: 'hazel|send|example.com' }), 'example.com');
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: JSON.stringify(['hazel|send|api.example.com', ['web'], '']) }), 'api.example.com');
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: 'hazel|send|curl' }), '', 'a command name is not a destination');
  assert.strictEqual(CH.sendTarget({ cls: 'send', allowKey: 'hazel|send|' }), '');
  assert.strictEqual(CH.sendTarget({ cls: 'write_outside', allowKey: 'hazel|write_outside|/tmp' }), '');
});

test('r1: the approval What is this? names the send grant\'s recipient or host, on the desktop card and the phone sheet; other classes keep their sentence', () => {
  const ev = { id: 'a1', agent: 'hazel', agentDisplay: 'Hazel', cls: 'send', summary: 'Email the report', detail: { channel: 'email', to: 'sam@example.com' }, allowKey: 'hazel|send|email:sam@example.com', expiresAt: new Date(Date.now() + 600000).toISOString() };
  const want = 'Approve once lets this one action run; it is not remembered. Approve sending outside this computer for 1 hour also lets Hazel send to sam@example.com for the next hour, and only there.';   // changed on purpose (confirm-card polish 2)
  assert.strictEqual(CH.headerModel(ev, { approval: true }).more.undoLine, want);
  const d = desktop();
  d.ctx.upsert(ev);
  const card = d.doc.querySelector('.approval-card');
  card.querySelector('.cch-more-btn').click();
  assert.ok(texts(card, '.cch-line').includes(want), 'desktop');
  const p = phone();
  const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
  p.ctx.render(sheet, ev, 0);
  sheet.querySelector('.cch-more-btn').click();
  assert.ok(texts(sheet, '.cch-line').includes(want), 'phone');
  assert.strictEqual(d.fetches.length + p.calls.length, 0, 'not answered');
  // unknown target
  assert.strictEqual(CH.headerModel({ ...ev, detail: {}, allowKey: 'hazel|send|curl' }, { approval: true }).more.undoLine,
    'Approve once lets this one action run; it is not remembered. Approve sending outside this computer for 1 hour also lets Hazel send to the same recipient or host for the next hour, and only there.');
  // another class: the sentence with that kind's button words (changed on purpose, confirm-card polish 2)
  assert.strictEqual(CH.headerModel({ ...ev, cls: 'write_outside' }, { approval: true }).more.undoLine,
    'Approve once lets this one action run; it is not remembered. Approve writing outside its folders for 1 hour also lets Hazel do this kind of action for the next hour.');
  assert.strictEqual(CH.headerModel({ ...ev, cls: 'something_new' }, { approval: true }).more.undoLine,
    'Approve once lets this one action run; it is not remembered. Approve this kind for 1 hour also lets Hazel do this kind of action for the next hour.');
});

// ── confirm card design pass (P1-P5) ───────────────────────────────────────────────────────────────────────────
// One function's source by name (brace matching), to run it in a page's test context.
function fnFrom(src, name) {
  const a = src.indexOf(`function ${name}(`);
  assert.ok(a >= 0, `${name} is in the page`);
  const open = src.indexOf('{', src.indexOf(')', a));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(a, i + 1);
  }
  return '';
}

test('P1: under "<Name> is asking" comes the question in bold, then the Why line, the wait line and What is this? (desktop, phone, approvals)', () => {
  const order = (host) => host.all().map((n) => n.className.split(' ')).filter((c) => c.some((x) => ['cch-asking', 'cch-question', 'cch-why', 'cch-wait', 'cch-more-btn'].includes(x)))
    .map((c) => c.find((x) => x.startsWith('cch-') && x !== 'cch-more'));
  const want = ['cch-asking', 'cch-question', 'cch-why', 'cch-wait', 'cch-more-btn'];
  for (const card of [ASK, CHANGE]) {
    const d = desktop();
    d.ctx.show(card, 'chat-1');
    const modal = d.doc.querySelector('.question-modal');
    assert.deepStrictEqual(order(modal), want, `desktop ${card.kind}`);
    assert.strictEqual(modal.querySelector('.cch-question').textContent, card.questions[0].question, 'the bold line is the question');
    assert.strictEqual(modal.querySelector('.cch-top').querySelector('.cch-why'), null, 'the Why line is no longer above the question');
    const p = phone();
    p.ctx.show(card);
    const box = p.messages.querySelector('.question');
    assert.deepStrictEqual(order(box), want, `phone ${card.kind}`);
    assert.strictEqual(box.querySelector('.cch-question').textContent, card.questions[0].question);
  }
  // the kind label (q.header) stays a small line above the question
  const d = desktop();
  d.ctx.show({ ...ASK, request_id: 'r3', questions: [{ ...ASK.questions[0], header: 'Report' }] }, 'chat-1');
  const kids = d.doc.querySelector('.question-scroll').children.map((c) => c.className);
  assert.deepStrictEqual(kids.slice(0, 4), ['cch-top', 'question-header', 'question-text cch-question', 'cch-bottom']);
  // the approval card: the asking line, the summary, then the Why line and the wait
  d.ctx.upsert({ id: 'a1', agent: 'hazel', agentDisplay: 'Hazel', cls: 'admin', summary: 'Edit the file', detail: { reason: 'it is outside its folders' }, expiresAt: new Date(Date.now() + 600000).toISOString() });
  const ap = d.doc.querySelector('.approval-card');
  assert.deepStrictEqual(ap.children.map((c) => c.className).slice(0, 3), ['cch-top', 'approval-summary', 'cch-bottom']);
  assert.deepStrictEqual(ap.querySelector('.cch-bottom').children.map((c) => c.className).slice(0, 2), ['cch-why', 'cch-wait']);
  // bold and a little larger than the body, on both pages
  for (const page of ['index.html', 'mobile.html']) {
    const rule = (read(page).match(/\n\s*([^\n{]*\.cch-question[^\n{]*)\{([^}]*)\}/) || [])[2] || '';
    assert.match(rule, /font-weight: 600/, page);
    assert.match(rule, /font-size: 1\.05em/, page);
  }
});

test('P2: the restart line says "current conversation" (no "session"), in the shared help, the header fallback and the card rows', () => {
  assert.strictEqual(H.restartLine('agent-session', 'Sam'), "Restarts Sam's current conversation (not your whole Maestro).");
  assert.ok(!read('lib/ui-card-header.js').includes('conversation session'));
  assert.ok(!read('lib/ui-settings-help.js').includes('conversation session'));
  assert.strictEqual(H.fixedRows({ name: 'x', agent: 'sam', before: 1, after: 2, restartKind: 'agent-session' }, { name: 'Sam' }).find((r) => r[0] === '')[1],
    "Restarts Sam's current conversation (not your whole Maestro).");
});

test('P3: the desktop card keeps its answer buttons outside the scrolling part; the help panel scrolls in its own box (both pages)', () => {
  for (const card of [ASK, CHANGE]) {
    const d = desktop();
    d.ctx.show(card, 'chat-1');
    const modal = d.doc.querySelector('.question-modal');
    assert.ok(modal.classList.contains('question-ask'));
    const scroll = modal.querySelector('.question-scroll');
    const acts = modal.querySelector('.question-actions');
    assert.strictEqual(acts.parentNode, modal, 'the buttons are the card\'s own foot');
    assert.strictEqual(scroll.querySelector('.question-actions'), null, 'not inside the scrolling part');
    assert.ok(scroll.querySelector('.cch-more'), 'the help panel is in the scrolling part');
    assert.ok(acts.querySelector('#question-submit'), 'Submit / Confirm is in the foot');
  }
  const css = read('index.html');
  const rule = (sel) => { const i = css.indexOf(sel + ' {'); assert.ok(i >= 0, sel); return css.slice(i, css.indexOf('}', i)); };
  assert.match(rule('.question-modal.question-ask'), /display: flex; flex-direction: column; max-height: 90vh; overflow: hidden/);
  assert.match(rule('.question-ask > .question-scroll'), /min-height: 0; overflow-y: auto/);
  assert.match(rule('.question-ask > .question-actions'), /flex-shrink: 0/);
  for (const page of ['index.html', 'mobile.html']) {
    const r = (read(page).match(/\n\s*\.cch-more \{([^}]*)\}/) || [])[1] || '';
    assert.match(r, /max-height: 40vh; overflow-y: auto/, `${page}: the help scrolls inside its own box`);
  }
});

test('P4: phone: a question card waiting in the open chat folds the suggestion card and leaves that question out of the bar; both come back after', () => {
  const p = phone();
  const slot = p.doc.body.appendChild(p.doc.createElement('div')); slot.id = 'team-offer-slot';
  vm.runInContext([
    "var screen = 'chat'; let composerTight = false; let teamOfferOpen = false; let questionFold = false; let forYouListOpen = false; let forYouWatch = null;",
    "let teamSetup = { offer: 'pending', lead: { name: 'hazel', display: 'Hazel' }, setups: [] };",
    "let forYouItems = [{ agent: 'hazel', label: 'Hazel', kind: 'question', turnId: 'r1', at: 1 }, { agent: 'sam', label: 'Sam', kind: 'question', turnId: 'r8', at: 2 }];",
    'function isAdmin() { return true; } function teamSetupLeadDisplay() { return "Hazel"; } function teamSetupUndoHtml() { return ""; }',
    'function forYouGet() { return forYouItems; } function forYouRowsMark() {} function forYouPlace(bar) { if (!bar.parentNode) document.body.appendChild(bar); } function forYouClear() {} function forYouSet() {}',
    ...['teamSetupOfferHtml', 'teamSetupSlotPaint', 'ownerNoticeText', 'forYouBarHtml', 'forYouPaint'].map((n) => fnFrom(mob, n)),
    'this.paintSlot = teamSetupSlotPaint; this.paintBar = forYouPaint; this.tap = () => { teamOfferOpen = !teamOfferOpen; teamSetupSlotPaint(); }; this.tight = (on) => { composerTight = on; teamSetupSlotPaint(); };',
  ].join('\n'), p.ctx);
  const bar = () => { const b = p.doc.getElementById('for-you'); return b && b.isConnected ? b.textContent : ''; };
  p.ctx.paintSlot(); p.ctx.paintBar();
  assert.match(slot.textContent, /Show me the proposal/, 'no question: the card is open');
  assert.match(bar(), /2 questions need your answer/);
  // the question arrives in Hazel's open chat
  p.ctx.show(ASK);
  assert.match(slot.textContent, /Hazel has a suggestionTap to open/, 'folded to its one line');
  assert.doesNotMatch(slot.textContent, /Show me the proposal/);
  assert.strictEqual(bar(), 'Sam needs your answerOpen✕', 'Hazel\'s question is on screen: the bar shows only the other one');
  // a tap on the folded line still opens it, and folds it again
  p.ctx.tap();
  assert.match(slot.textContent, /Show me the proposal/);
  p.ctx.tap();
  assert.match(slot.textContent, /Tap to open/);
  // in another chat the bar shows Hazel's question again
  p.ctx.current = 'sam';
  p.ctx.paintBar();
  assert.match(bar(), /2 questions need your answer/);
  p.ctx.current = 'hazel';
  p.ctx.paintBar();
  assert.strictEqual(bar(), 'Sam needs your answerOpen✕');
  // answered: the card unfolds
  const box = p.messages.querySelector('.question');
  box.querySelector('.opt').click();
  box.querySelector('.qsubmit').click();
  assert.match(slot.textContent, /Show me the proposal/, 'answered: open again');
  assert.doesNotMatch(slot.textContent, /Tap to open/);
  // a second question, then it is closed by the hub while the keyboard is up: it stays folded (the keyboard rule)
  p.ctx.show({ ...ASK, request_id: 'r2' });
  assert.match(slot.textContent, /Tap to open/);
  p.ctx.tight(true);
  vm.runInContext(fnFrom(mob, 'closeQuestion') + '\nfunction questionNoAnswerLine(t) { return t; } this.close = closeQuestion;', p.ctx);
  p.ctx.close('r2', 'answered');
  assert.match(slot.textContent, /Tap to open/, 'gone, but the keyboard keeps it folded');
  p.ctx.tight(false);
  assert.match(slot.textContent, /Show me the proposal/);
  // the hooks: every way a box comes or goes repaints; the desktop page has none of it
  const sq = fnFrom(mob, 'showQuestion');
  assert.strictEqual((sq.match(/questionCardFoldSync\(\)/g) || []).length, 5, 'put back, answered, the change card, the choices-only card, the question card');   // changed on purpose (confirm-card polish P1)
  assert.match(fnFrom(mob, 'closeQuestion'), /questionCardFoldSync\(\)/);
  assert.match(fnFrom(mob, 'openChat'), /chatEl\(\)\.innerHTML = '';\n\s*addNote\('Loading…'\);\n\s*if \(typeof questionCardFoldSync === 'function'\) questionCardFoldSync\(\);/);
  assert.doesNotMatch(app, /questionCardFoldSync|questionFold/);
});

// ── the change strip steps aside for a waiting question card (phone only) ─────────────────────────────────────────
// While a question card waits in the open chat the strip of change lines keeps the space it would take; its class hides it
// (mobile.html), nothing is emptied or dismissed. changeStripFoldSync judges by the boxes in the page (questionCardWaiting),
// which the chat switch clears, so a card already waiting after a page reload hides the strip too.
test('the change strip steps aside while a question card waits in the open chat, and comes back after (phone)', () => {
  const mob = read('mobile.js');
  const css = read('mobile.html');
  assert.match(css, /\.change-strip\.change-strip-hidden \{ display: none; \}/, 'the class hides the strip');
  // the page's own wiring: the fold sync and the chat switch call it; the strip's own load ends by it too (stripPaint rewrites the class)
  assert.match(fnFrom(mob, 'questionCardFoldSync'), /changeStripFoldSync\(\)/);
  assert.match(fnFrom(mob, 'openChat'), /changeStripLoad\(\);[^\n]*\n\s*changeStripFoldSync\(\);/);
  assert.match(fnFrom(mob, 'changeStripLoad'), /\.then\(\(\) => changeStripFoldSync\(\)\)/);
  assert.doesNotMatch(app, /changeStripFoldSync|change-strip-hidden/, 'the desktop page has none of it');
  // the fake DOM: the strip in the page with its lines, and the real question functions sliced out of mobile.js
  const p = phone();
  const host = p.doc.body.appendChild(p.doc.createElement('div'));
  host.id = 'change-strip'; host.className = 'change-strip'; host.setAttribute('class', 'change-strip');
  const line = host.appendChild(p.doc.createElement('div')); line.className = 'change-line';
  const undo = line.appendChild(p.doc.createElement('button')); undo.className = 'change-undo'; undo.textContent = 'Undo';
  const hidden = () => host.classList.contains('change-strip-hidden');
  vm.runInContext([
    'var screen = "chat";',
    ...['questionBoxWaiting', 'questionCardWaiting', 'questionCardFoldSync', 'changeStripFoldSync'].map((n) => fnFrom(mob, n)),
    'this.fold = questionCardFoldSync;',
  ].join('\n'), p.ctx);
  assert.strictEqual(host.textContent.includes('Undo'), true, 'the lines and their Undo buttons are in the strip');
  assert.strictEqual(hidden(), false, 'no card: the strip is shown');
  // a card arrives in the open chat
  p.ctx.show(ASK);
  assert.strictEqual(hidden(), true, 'the strip steps aside, its lines still in the page');
  assert.strictEqual(host.querySelectorAll('.change-undo').length, 1, 'the Undo button was not removed');
  // answered: the box shows the done line (the page's submit) and leaves the page (retireSoon)
  const box = p.messages.querySelector('.question');
  box.innerHTML = '<div class="done">Answered</div>';
  box.remove();
  p.ctx.fold();   // what the page's submit and closeQuestion call
  assert.strictEqual(hidden(), false, 'answered: the strip is back');
  // withdrawn / timed out while the page is open: a closed box (no entry in questionBoxes) is not waiting
  vm.runInContext(fnFrom(mob, 'closeQuestion') + '\nfunction questionNoAnswerLine(t) { return t; } this.close = closeQuestion;', p.ctx);
  p.ctx.show({ ...ASK, request_id: 'r9' });
  assert.strictEqual(hidden(), true, 'a new card: aside again');
  p.ctx.close('r9', 'no_answer', 600);
  assert.strictEqual(hidden(), false, 'timed out: the strip is back');
  // a chat switch: the other chat has no waiting card (the switch clears the chat; the page's openChat calls both syncs)
  p.ctx.show({ ...ASK, request_id: 'r10' });   // a new request id: the page's own ask_user would carry a new one
  assert.strictEqual(hidden(), true, 'Hazel\'s card waits again');
  p.messages.innerHTML = '';   // what openChat does before its fold sync
  p.ctx.fold();
  assert.strictEqual(hidden(), false, 'switched to a chat without a card: the strip is back');
});

test('P5: What is this? starts with the card\'s own "about" (heading "What it is"), as text, on both pages; none when empty or on an approval', () => {
  const about = 'Lets <b>agents</b> keep notes & "remember" things. Cost: a little more per reply.';
  const BEH = { request_id: 'r4', agent: 'hazel', agentDisplay: 'Hazel', kind: 'behaviour_change', reason: 'You asked for it.', waitSeconds: 600, about,
    questions: [{ question: 'Hazel wants to turn on "Notes". Turn it on?', options: [{ label: 'Turn it on' }, { label: 'Not now' }] }] };
  const m = CH.headerModel(BEH, { lookupAgent: lookup });
  assert.strictEqual(m.more.about, about);
  assert.strictEqual(CH.headerModel({ ...BEH, about: '' }, {}).more.about, '');
  assert.strictEqual(CH.headerModel({ ...BEH, about: 'x'.repeat(2000) }, {}).more.about.length, 1700, 'capped (changed on purpose, confirm-card polish P5: 1700, room for the whole changes and costs texts)');
  assert.strictEqual(CH.headerModel({ ...BEH, about: 'x'.repeat(900) }, {}).more.about.length, 900, 'a long text is kept in full up to the cap');
  assert.strictEqual(CH.headerModel({ id: 'a1', agent: 'hazel', cls: 'admin', about }, { approval: true }).more.about, '', 'never on an approval');
  const check = (panel, where) => {
    const kids = panel.children;
    assert.strictEqual(kids[0].className, 'cch-more-h', where); assert.strictEqual(kids[0].textContent, 'What it is', where);
    assert.strictEqual(kids[1].className, 'cch-more-p cch-about', where); assert.strictEqual(kids[1].textContent, about, `${where}: the words as they are`);
    assert.strictEqual(panel.querySelector('b'), null, `${where}: no markup from the words`);
    assert.strictEqual(texts(panel, '.cch-line')[0], 'If you press Turn it on: Hazel goes ahead with it.', `${where}: then the per-button lines`);
  };
  const d = desktop();
  d.ctx.show(BEH, 'chat-1');
  d.doc.querySelector('.cch-more-btn').click();
  check(d.doc.querySelector('.cch-more'), 'desktop');
  const p = phone();
  p.ctx.show(BEH);
  const box = p.messages.querySelector('.question');
  box.querySelector('.cch-more-btn').click();
  check(box.querySelector('.cch-more'), 'phone');
  // empty: the panel starts with the button lines
  const d2 = desktop();
  d2.ctx.show({ ...BEH, about: '' }, 'chat-1');
  d2.doc.querySelector('.cch-more-btn').click();
  assert.strictEqual(d2.doc.querySelector('.cch-more').children[0].className, 'cch-line');
  // the stream event's about reaches the card on both pages
  for (const src of [app, mob]) assert.match(fnFrom(src, 'cardHeaderFields'), /'onNoAnswer', 'about', 'choicesOnly', 'yesLabel', 'stepUp', 'recommend'\]/);   // changed on purpose (every approval card carries recommend; confirm-card polish P1: choicesOnly travels too; confirm-card polish 2: yesLabel too; MyMaestroNet S2: stepUp too, so a share card rebuilt from a hub event still asks for the password)
});

test('phone: a question box whose top would sit above the chat opens with "<Name> is asking" in view (it fits, but a notice card follows it)', () => {
  const mob = read('mobile.js');
  // geometry follows the scroll: the box's top moves up as scrollTop grows; bump() stands for the new-features card, which moves after
  // the box and scrolls a chat near its bottom back to the bottom before the next frame
  const run = (boxTop0, boxH, viewTop, viewH, bump) => {
    const view = { scrollTop: 1000, clientHeight: viewH, getBoundingClientRect: () => ({ top: viewTop }) };
    const box = { isConnected: true, offsetHeight: boxH, getBoundingClientRect: () => ({ top: boxTop0 - (view.scrollTop - 1000) }) };
    const frames = [];
    const ctx = { $: () => view, stick: true, box, requestAnimationFrame: (f) => frames.push(f) };
    vm.runInNewContext(`${fnFrom(mob, 'questionBoxTopInView')}\nquestionBoxTopInView(box);`, ctx);
    if (bump) view.scrollTop = 1000;
    for (const f of frames) f();
    return { scrollTop: view.scrollTop, stick: ctx.stick };
  };
  // fits (500 px in a 565 px view) but its top is 60 px above the view: scrolled up by 60, the chat stops following
  assert.deepStrictEqual(run(35, 500, 95, 565, false), { scrollTop: 940, stick: false });
  // the same, and the new-features card scrolls back to the bottom before the next frame: the next frame puts the top back in view
  assert.deepStrictEqual(run(35, 500, 95, 565, true), { scrollTop: 940, stick: false });
  // taller than the view: its top at the top of the view (as before)
  assert.deepStrictEqual(run(-200, 900, 95, 565, false), { scrollTop: 705, stick: false });
  // fully in view: nothing moves, the chat keeps following
  assert.deepStrictEqual(run(150, 400, 95, 565, false), { scrollTop: 1000, stick: true });
  // both box paths (a hub confirm card and a question) call it after the scroll to the end
  const show = fnFrom(mob, 'showQuestion');
  assert.strictEqual((show.match(/questionBoxTopInView\(box\)/g) || []).length, 3);   // changed on purpose (confirm-card polish P1: the choices-only box too)
});

// ── confirm-card polish (P1-P8) ────────────────────────────────────────────────────────────────────────────────
const CHOICES = { request_id: 'c1', agent: 'hazel', agentDisplay: 'Hazel', kind: 'behaviour_change', choicesOnly: true, reason: 'You asked for notes.', reasonFrom: 'agent', waitSeconds: 600, onNoAnswer: 'nothing',
  questions: [{ header: 'Changes to how agents behave', question: 'Turn on Notes?', options: [{ label: 'Turn on', description: 'Hazel keeps notes' }, { label: 'Leave as is' }] }] };
const SKIPPY = { request_id: 's1', agent: 'hazel', agentDisplay: 'Hazel', kind: 'ask_user', reason: 'Need it.', reasonFrom: 'agent', waitSeconds: 600,
  questions: [{ header: 'Report', question: 'Which?', options: [{ label: 'Short' }, { label: 'Long' }, { label: 'Skip', description: 'Leave this for later' }] }] };
const RESEARCH = { request_id: 'd1', agent: 'hazel', agentDisplay: 'Hazel', kind: 'deep_research', reason: 'A deep run reads many sources.', reasonFrom: 'hub', waitSeconds: 120, onNoAnswer: 'carry-on',
  questions: [{ header: 'Deep research', question: 'Research this?', options: [{ label: 'Yes, quick' }, { label: 'No' }, { label: 'Skip', description: 'Leave this for later' }] }] };

test('P1 desktop: a choices-only card has only its option buttons: no Skip, typed box, divider, hint or Submit; one tap answers at once', () => {
  for (const card of [CHOICES, { ...CHOICES, choicesOnly: undefined }, { ...CHOICES, kind: 'model_offer', choicesOnly: undefined }, { ...CHOICES, kind: 'connector_access', choicesOnly: undefined }, { ...CHOICES, kind: 'team_set', choicesOnly: undefined }]) {
    const d = desktop();
    d.ctx.show(card, 'chat-1');
    const modal = d.doc.querySelector('.question-modal');
    assert.ok(modal, card.kind);
    for (const sel of ['#question-skip', '#question-custom-input', 'textarea', '.question-divider', '#question-hint', '.question-hint', '#question-submit', '.question-actions']) assert.strictEqual(modal.querySelector(sel), null, `${card.kind}: no ${sel}`);
    const btns = modal.querySelectorAll('.question-option');
    assert.deepStrictEqual(btns.map((b) => b.dataset.label), ['Turn on', 'Leave as is']);
    assert.ok(btns.every((b) => b.tagName === 'BUTTON' && b.getAttribute('type') === 'button'), 'real buttons');
    assert.deepStrictEqual(texts(modal, '.cch-asking'), ['Hazel is asking'], 'the header stays');
    assert.ok(modal.querySelector('.cch-more-btn'), 'What is this? stays');
    assert.strictEqual(d.fetches.length, 0);
    btns[0].click();
    assert.strictEqual(d.fetches.length, 1, 'one tap answers');
    assert.deepStrictEqual(JSON.parse(d.fetches[0][1].body).answers, { 0: 'Turn on' });
    assert.strictEqual(d.doc.querySelector('.question-overlay'), null, 'the card closes');
  }
  const d = desktop();
  d.ctx.show(CHOICES, 'chat-1');
  d.doc.querySelectorAll('.question-option')[1].click();
  assert.deepStrictEqual(JSON.parse(d.fetches[0][1].body).answers, { 0: 'Leave as is' });
  // a Skip option an older hub left in the list is not drawn
  const d2 = desktop();
  d2.ctx.show({ ...CHOICES, choicesOnly: undefined, questions: [{ ...CHOICES.questions[0], options: [...CHOICES.questions[0].options, { label: 'Skip' }] }] }, 'chat-1');
  assert.deepStrictEqual(d2.doc.querySelectorAll('.question-option').map((b) => b.dataset.label), ['Turn on', 'Leave as is']);
});

test('P1 desktop: the agent\'s own ask_user card and the research card keep Skip, the typed box and Submit; the mark is ignored on ask_user', () => {
  for (const card of [SKIPPY, RESEARCH, { ...SKIPPY, choicesOnly: true }]) {
    const d = desktop();
    d.ctx.show(card, 'chat-1');
    const modal = d.doc.querySelector('.question-modal');
    assert.ok(modal.querySelector('#question-skip'), `${card.kind}: Skip`);
    assert.ok(modal.querySelector('#question-custom-input'), `${card.kind}: typed box`);
    assert.ok(modal.querySelector('#question-submit') && modal.querySelector('.question-divider') && modal.querySelector('#question-hint'));
    assert.strictEqual(modal.querySelector('#question-hint').textContent, 'Pick an answer, then press Submit.');
    modal.querySelector('.question-option').click();
    assert.strictEqual(d.fetches.length, 0, 'a tap only selects');
  }
  // checklist / several questions: never choices-only
  assert.strictEqual(CH.choicesOnly({ kind: 'behaviour_change', choicesOnly: true, questions: [{ question: 'a', options: [{ label: 'x' }], checklist: [{ id: 1 }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'behaviour_change', questions: [{ question: 'a', options: [{ label: 'x' }] }, { question: 'b', options: [{ label: 'y' }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'team_plan', questions: [{ question: 'a', options: [{ label: 'x' }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'deep_research', questions: [{ question: 'a', options: [{ label: 'x' }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'ask_user', questions: [{ question: 'a', options: [{ label: 'x' }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'change_setting', fixed: true, change: { name: 'x' }, questions: [{ question: 'a', options: [{ label: 'Confirm' }] }] }), false);
  assert.strictEqual(CH.choicesOnly({ kind: 'behaviour_change', questions: [{ question: 'a', options: [{ label: 'x' }] }] }), true);
  assert.strictEqual(CH.choicesOnly({ questions: [{ question: 'a', options: [{ label: 'x' }] }] }), false, 'an old record without a kind keeps today\'s card');
});

test('P1 phone: a choices-only box has only its option buttons: no Skip, typed box, hint or Submit; one tap answers at once; ask_user and research boxes are unchanged', () => {
  for (const card of [CHOICES, { ...CHOICES, choicesOnly: undefined, kind: 'team_set' }]) {
    const p = phone();
    p.ctx.show(card);
    const box = p.messages.querySelector('.question');
    for (const sel of ['.qskip', 'textarea', '.qcustom', '.qhint', '.qsubmit', '.qactions']) assert.strictEqual(box.querySelector(sel), null, `no ${sel}`);
    const btns = box.querySelectorAll('button.opt');
    assert.strictEqual(btns.length, 2);
    assert.deepStrictEqual(texts(box, '.cch-asking'), ['Hazel is asking']);
    assert.strictEqual(p.calls.length, 0);
    btns[0].click();
    assert.strictEqual(p.calls.length, 1, 'one tap answers');
    assert.deepStrictEqual(JSON.parse(p.calls[0][1].body).answers, { 0: 'Turn on' });
    assert.strictEqual(box.querySelector('.done').textContent, 'Answered: Turn on');
  }
  for (const card of [SKIPPY, RESEARCH]) {
    const p = phone();
    p.ctx.show(card);
    const box = p.messages.querySelector('.question');
    assert.ok(box.querySelector('.qskip') && box.querySelector('textarea') && box.querySelector('.qsubmit'), card.kind);
    assert.strictEqual(box.querySelector('.qhint').textContent, 'Pick an answer, then press Submit.');
  }
});

test('P2: a fixed change card draws change.yesLabel / noLabel (else "Yes, change it" / "No, leave it") and still sends Confirm / Cancel; the panel lines use the same words', () => {
  const withLabels = { ...CHANGE, request_id: 'f1', change: { ...CHANGE.change, yesLabel: 'Yes, stop all agents', noLabel: 'No, keep them running' } };
  const d = desktop();
  d.ctx.show(withLabels, 'chat-1');
  assert.strictEqual(d.doc.getElementById('question-submit').textContent, 'Yes, stop all agents');
  assert.strictEqual(d.doc.getElementById('question-cancel').textContent, 'No, keep them running');
  d.doc.getElementById('question-cancel').click();
  assert.deepStrictEqual(JSON.parse(d.fetches[0][1].body).answers, { 0: 'Cancel' });
  const d2 = desktop();
  d2.ctx.show(CHANGE, 'chat-1');
  assert.strictEqual(d2.doc.getElementById('question-submit').textContent, 'Yes, change it');
  assert.strictEqual(d2.doc.getElementById('question-cancel').textContent, 'No, leave it');
  d2.doc.getElementById('question-submit').click();
  assert.deepStrictEqual(JSON.parse(d2.fetches[0][1].body).answers, { 0: 'Confirm' });
  const p = phone();
  p.ctx.show(withLabels);
  const box = p.messages.querySelector('.question');
  assert.strictEqual(box.querySelector('.qsubmit').textContent, 'Yes, stop all agents');
  assert.strictEqual(box.querySelector('.qcancel').textContent, 'No, keep them running');
  box.querySelector('.qsubmit').click();
  assert.deepStrictEqual(JSON.parse(p.calls[0][1].body).answers, { 0: 'Confirm' });
  const p2 = phone();
  p2.ctx.show(CHANGE);
  assert.strictEqual(p2.messages.querySelector('.qcancel').textContent, 'No, leave it');
  p2.messages.querySelector('.qcancel').click();
  assert.deepStrictEqual(JSON.parse(p2.calls[0][1].body).answers, { 0: 'Cancel' });
  const m = CH.headerModel(withLabels, { lookupAgent: lookup });
  assert.strictEqual(m.more.confirmLine, 'If you press Yes, stop all agents: Keep this agent in a box changes to off.');
  assert.strictEqual(m.more.cancelLine, 'If you press No, keep them running: nothing changes.');
  // approvals keep Approve / Deny
  assert.strictEqual(CH.headerModel({ id: 'a', agent: 'hazel', cls: 'admin' }, { approval: true }).more.confirmLine, 'If you press Approve: Hazel does this one action.');
});

test('P3: the wait line for a card whose agent carries on without an answer; nothing, quick-research and denied are unchanged; no onNoAnswer means nothing', () => {
  const T = Date.parse('2026-11-29T12:00:00.000Z');
  const card = { agent: 'hazel', kind: 'ask_user', waitSeconds: 600, askedAt: new Date(T).toISOString(), onNoAnswer: 'carry-on' };
  const at = (ms, c = card) => CH.headerModel(c, { lookupAgent: lookup, now: T + ms }).waitLine;
  assert.strictEqual(at(0), 'Hazel is waiting for your answer. If nobody answers within 10 minutes, Hazel carries on without an answer.');
  assert.strictEqual(at(10 * 60000), 'Hazel is waiting for your answer. Time is almost up: if nobody answers now, Hazel carries on without an answer.');
  const { onNoAnswer, ...old } = card; void onNoAnswer;
  assert.strictEqual(at(0, old), 'Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.');
  assert.strictEqual(at(0, { ...card, onNoAnswer: 'nothing' }), 'Hazel is waiting for your answer. If nobody answers within 10 minutes, nothing changes and Hazel is told.');
  assert.match(at(0, { ...card, onNoAnswer: 'quick-research' }), /a quick research run starts/);
  assert.strictEqual(CH.headerModel(RESEARCH, { lookupAgent: lookup }).waitLine, 'Hazel is waiting for your answer. If nobody answers within 2 minutes, Hazel carries on without an answer.');
});

test('P4: the agent\'s words are labelled "<Name>\'s reason:", the hub\'s "Why:", an approval "Why this needs you:"; one wording on both pages', () => {
  assert.strictEqual(CH.headerModel(ASK, {}).why, "Hazel's reason: I need to know which report to send.");
  assert.strictEqual(CH.headerModel(RESEARCH, {}).why, 'Why: A deep run reads many sources.');
  assert.strictEqual(CH.headerModel({ id: 'a', agent: 'hazel', cls: 'admin', reason: 'Rule.' }, { approval: true }).why, 'Why this needs you: Rule.');
  assert.ok(!read('lib/ui-card-header.js').includes("words):"), 'the old label is gone');
  for (const f of ['app.js', 'mobile.js', 'index.html', 'mobile.html']) assert.ok(!read(f).includes("in ${name}'s words"), f);
});

test('P5: What is this? keeps When to change it and Default behind a "More about this setting" button (folded, aria-expanded), Default starts with a capital, the kind label is its first small line', () => {
  const d = desktop();
  d.ctx.show({ ...CHANGE, questions: [{ ...CHANGE.questions[0], header: 'Change a setting' }] }, 'chat-1');
  const modal = d.doc.querySelector('.question-modal');
  assert.strictEqual(modal.querySelector('.question-header'), null, 'the kind label is not in the card body');
  modal.querySelector('.cch-more-btn').click();
  const panel = modal.querySelector('.cch-more');
  assert.strictEqual(panel.children[0].className, 'cch-more-kind');
  assert.strictEqual(panel.children[0].textContent, 'Change a setting');
  const more = panel.querySelector('.cch-more-set');
  assert.strictEqual(more.tagName, 'BUTTON'); assert.strictEqual(more.getAttribute('type'), 'button'); assert.strictEqual(more.textContent, 'More about this setting');
  assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
  const extra = d.doc.getElementById(more.getAttribute('aria-controls'));
  assert.strictEqual(extra.hidden, true, 'folded by default');
  assert.deepStrictEqual(texts(extra, '.cch-more-h'), ['When to change it', 'Default']);
  assert.deepStrictEqual(texts(extra, '.cch-more-p'), ['Keep the box on for agents you share.', 'Follow the family default.']);
  assert.strictEqual(panel.children.filter((c) => c.className === 'cch-more-h').map((c) => c.textContent).join('|'), 'What it does|Risk', 'the first screen: What it does and Risk');
  assert.ok(panel.querySelector('.cch-where'), 'Show where I was asked is on the first screen');
  more.click();
  assert.strictEqual(more.getAttribute('aria-expanded'), 'true'); assert.strictEqual(extra.hidden, false);
  more.click();
  assert.strictEqual(more.getAttribute('aria-expanded'), 'false'); assert.strictEqual(extra.hidden, true);
  assert.strictEqual(d.fetches.length, 0, 'never answers');
  assert.ok(d.doc.querySelector('.question-overlay'), 'never closes the card');
  // a card with no When / Default has no More button
  const d2 = desktop();
  d2.ctx.show({ ...CHANGE, request_id: 'f9', change: { ...CHANGE.change, recordId: 'OPT-9999' } }, 'chat-1');
  d2.doc.querySelector('.cch-more-btn').click();
  assert.strictEqual(d2.doc.querySelector('.cch-more-set'), null);
  // the phone: the same panel; its box has no .qh for a card with a kind, and keeps it for an old record without one
  const p = phone();
  p.ctx.show({ ...CHANGE, questions: [{ ...CHANGE.questions[0], header: 'Change a setting' }] });
  const box = p.messages.querySelector('.question');
  box.querySelector('.cch-more-btn').click();
  assert.strictEqual(box.querySelector('.cch-more').children[0].textContent, 'Change a setting');
  assert.strictEqual(box.querySelector('.cch-more-set').getAttribute('aria-expanded'), 'false');
  const p2 = phone();
  p2.ctx.show({ request_id: 'o1', agent: 'hazel', questions: [{ header: 'Report', question: 'Which?', options: [{ label: 'A' }] }] });
  assert.strictEqual(p2.messages.querySelector('.qh').textContent, 'Report', 'an old record without a kind keeps the line in the box');
  const p3 = phone();
  p3.ctx.show(CHOICES);
  assert.strictEqual(p3.messages.querySelector('.qh'), null, 'not between the asking line and the question');
  p3.messages.querySelector('.cch-more-btn').click();
  assert.strictEqual(p3.messages.querySelector('.cch-more-kind').textContent, 'Changes to how agents behave');
  const d3 = desktop();
  d3.ctx.show({ request_id: 'o2', agent: 'hazel', questions: [{ header: 'Report', question: 'Which?', options: [{ label: 'A' }] }] }, 'chat-1');
  assert.strictEqual(d3.doc.querySelector('.question-header').textContent, 'Report', 'desktop: an old record keeps it too');
  const d4 = desktop();
  d4.ctx.show(SKIPPY, 'chat-1');
  assert.strictEqual(d4.doc.querySelector('.question-header').textContent, 'Report', 'the agent\'s own header stays on its own card');
});

test('P6: a change that acts the same today gets an "In practice" row after "What it means" (both pages use fixedRows); nothing without it', () => {
  const rows = H.fixedRows({ name: 'Keep this agent in a box', agent: 'Sam', before: 'the default', after: 'in a box', meaning: 'Sam would follow the default.', sameEffect: 'Nothing changes in practice today: this only keeps Sam in a box even if the default changes later.' });
  const i = rows.findIndex((r) => r[0] === 'What it means');
  assert.deepStrictEqual(rows[i + 1], ['In practice', 'Nothing changes in practice today: this only keeps Sam in a box even if the default changes later.']);
  assert.ok(!H.fixedRows({ name: 'x', before: 1, after: 2 }).some((r) => r[0] === 'In practice'));
  assert.ok(!H.fixedRows({ name: 'x', before: 1, after: 2, sameEffect: '  ' }).some((r) => r[0] === 'In practice'));
  assert.ok(!H.fixedRows({ name: 'x', before: 1, after: 2, sameEffect: 5 }).some((r) => r[0] === 'In practice'));
  const d = desktop();
  d.ctx.show({ ...CHANGE, change: { ...CHANGE.change, sameEffect: 'Nothing changes <b>today</b>.' } }, 'chat-1');
  const dts = d.doc.querySelectorAll('dt').map((n) => n.textContent);
  assert.ok(dts.includes('In practice'));
  assert.strictEqual(d.doc.querySelector('b'), null, 'escaped');
  const p = phone();
  p.ctx.show({ ...CHANGE, change: { ...CHANGE.change, sameEffect: 'Nothing changes today.' } });
  assert.ok(p.messages.querySelectorAll('dt').some((n) => n.textContent === 'In practice'));
});

test('P7: over Simple\'s Settings frame a question card keeps its own layout (body scrolls, buttons at the foot); the older rule stays for Create New Agent', () => {
  const css = read('index.html');
  assert.match(css, /html\.mm-settings-only \.question-modal \{ min-width: 0 !important;/, 'the Create New Agent rule is kept');
  const m = css.match(/html\.mm-settings-only \.question-modal\.question-ask \{([^}]*)\}/);
  assert.ok(m, 'the scoped rule');
  assert.match(m[1], /display: flex/); assert.match(m[1], /flex-direction: column/); assert.match(m[1], /overflow: hidden/); assert.match(m[1], /max-height: 92vh/);
  assert.ok(css.indexOf(m[0]) > css.indexOf('html.mm-settings-only .question-modal { min-width: 0'), 'after the broader rule');
});

// changed on purpose (confirm-card polish, Easel): the phone no longer stacks the two answers under 360 px (see the E3 tests below); the desktop rule stays
test('P8: the fixed card\'s buttons wrap and, under 360 px, stack full width on the desktop page', () => {
  for (const [page, actions, group] of [['index.html', '.question-fixed .question-actions', '.question-fixed .question-buttons']]) {
    const css = read(page);
    assert.match(css, new RegExp(actions.replace(/[.]/g, '\\.') + ' \\{ flex-wrap: wrap; \\}'), page);
    assert.match(css, new RegExp(group.replace(/[.]/g, '\\.') + ' \\{[^}]*flex-wrap: wrap'), page);
    assert.match(css, new RegExp(group.replace(/[.]/g, '\\.') + ' > button \\{[^}]*white-space: normal; overflow-wrap: anywhere'), page);
    const at = css.indexOf(actions + ' { flex-direction: column');
    assert.ok(at > css.lastIndexOf('@media (max-width: 360px) {', at) && css.lastIndexOf('@media (max-width: 360px) {', at) > css.indexOf(actions + ' { flex-wrap'), `${page}: stacked in a 360 px query`);
    assert.match(css.slice(at, at + 400), /> button \{ width: 100%; \}/, page);
  }
});

test('E3: phone answers stick to the bottom (fixed card, choices-only card, ask_user row); two answers side by side at any width; the stacking rule is gone', () => {
  const css = read('mobile.html');
  const rule = css.match(/\.question \.qactions, \.question \.qopts \{([^}]*)\}/);
  assert.ok(rule, 'one rule for the three answer areas');
  assert.match(rule[1], /position: sticky/); assert.match(rule[1], /bottom: 0/); assert.match(rule[1], /background: var\(--bg-card\)/); assert.match(rule[1], /border-top:/); assert.match(rule[1], /z-index: 2/);
  assert.match(css, /\.question \.qopts\.qopts-two \{ flex-direction: row; \}/);
  assert.match(css, /\.question-fixed \.qbuttons \{[^}]*flex-wrap: nowrap/);
  assert.match(css, /\.question-fixed \.qbuttons > button \{[^}]*flex: 1 1 0/);
  assert.match(css, /\.question \.qopts > button\.opt \{[^}]*margin-top: 0/);
  // the old stacking rule (under 360 px, one column) is gone from the phone page
  assert.ok(!/\.question-fixed \.qactions \{ flex-direction: column/.test(css), 'no stacking');
  assert.ok(!/\.question-fixed \.qbuttons \{ flex-direction: column/.test(css), 'no stacking');
  // no clipping ancestor between the box and #chat-scroll
  assert.match(css, /\.scroll \{[^}]*overflow-y: auto/);
  assert.doesNotMatch(css, /#messages \{[^}]*overflow/);
  assert.doesNotMatch(css, /\.question \{[^}]*overflow/);
});

test('E3: a choices-only card puts its option buttons in one .qopts container (two options: .qopts-two)', () => {
  const p = phone();
  p.ctx.show({ ...ASK, request_id: 'c1', choicesOnly: true, kind: 'confirm', questions: [{ question: 'Go?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
  const box = p.messages.querySelector('.question');
  const opts = box.querySelector('.qopts');
  assert.ok(opts, 'container');
  assert.ok(opts.className.includes('qopts-two'));
  assert.deepStrictEqual(opts.children.map((c) => c.className), ['opt', 'opt']);
  const p3 = phone();
  p3.ctx.show({ ...ASK, request_id: 'c2', choicesOnly: true, kind: 'confirm', questions: [{ question: 'Go?', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }] });
  assert.ok(!p3.messages.querySelector('.qopts').className.includes('qopts-two'), 'three stay in a column');
});

test('E4: approval buttons come in one order on both pages (Deny, Approve this kind for 1 hour, Approve); the phone adds a quiet "Decide later" line', () => {
  const ev = { id: 'a1', agent: 'hazel', cls: 'write_outside', summary: 'Write /tmp/x', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString() };
  const d = desktop();
  d.ctx.upsert({ ...ev, agentDisplay: 'Hazel' });
  // changed on purpose (confirm-card polish 2): the one-hour button names its kind
  assert.deepStrictEqual(d.doc.querySelector('.approval-card').querySelector('.approval-actions').children.map((c) => c.textContent), ['Deny', 'Approve writing outside its folders for 1 hour', 'Approve']);
  const dm = desktop();
  dm.ctx.upsert({ ...ev, id: 'a2', cls: 'module' });
  assert.deepStrictEqual(dm.doc.querySelector('.approval-card').querySelector('.approval-actions').children.map((c) => c.textContent), ['Deny', 'Approve']);
  const p = phone('sam');
  const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
  p.ctx.render(sheet, ev, 0);
  assert.deepStrictEqual(sheet.querySelector('.abtns').children.map((c) => c.textContent), ['Deny', 'Approve writing outside its folders for 1 hour', 'Approve', 'Decide later']);   // changed on purpose (confirm-card polish 2)
  assert.deepStrictEqual(sheet.querySelector('.abtns').children.map((c) => c.className), ['deny', 'ok1h', 'ok', 'later']);
  const sm = p.doc.body.appendChild(p.doc.createElement('dialog')); sm.id = 'approval-sheet';
  p.ctx.render(sm, { ...ev, id: 'a3', cls: 'module' }, 0);
  assert.deepStrictEqual(sm.querySelector('.abtns').children.map((c) => c.textContent), ['Deny', 'Approve', 'Decide later']);
  assert.match(read('mobile.html'), /#approval-sheet \.abtns \.later \{ background: none;/);
});

test('E5: change.yesDanger === true makes the fixed card\'s yes button red on both pages; otherwise unchanged', () => {
  const danger = { ...CHANGE, change: { ...CHANGE.change, yesDanger: true } };
  const d = desktop();
  d.ctx.show(danger, 'chat-1');
  assert.ok(d.doc.getElementById('question-submit').className.includes('question-danger'));
  const d2 = desktop();
  d2.ctx.show(CHANGE, 'chat-1');
  assert.ok(!d2.doc.getElementById('question-submit').className.includes('question-danger'));
  const d3 = desktop();
  d3.ctx.show({ ...CHANGE, change: { ...CHANGE.change, yesDanger: 'true' } }, 'chat-1');
  assert.ok(!d3.doc.getElementById('question-submit').className.includes('question-danger'), 'only boolean true');
  const p = phone();
  p.ctx.show(danger);
  assert.ok(p.messages.querySelector('.qsubmit').classList.contains('qdanger'));
  const p2 = phone();
  p2.ctx.show(CHANGE);
  assert.ok(!p2.messages.querySelector('.qsubmit').classList.contains('qdanger'));
  // changed on purpose (confirm-card polish 2): the red yes is the shared red fill (white text 5.6 to 1)
  assert.match(read('mobile.html'), /\.question \.qsubmit\.qdanger[^{]*\{ background: var\(--error-fill\)/);
  assert.match(read('index.html'), /#question-submit\.question-danger[^{]*\{ background: var\(--error-fill\)/);
});

test('P1-P8: the card header file stays text-only and free of emoji selectors and invisible characters', () => {
  // built from char codes, so this file holds no invisible character itself
  const bad = new RegExp('[' + String.fromCharCode(0x200b) + '-' + String.fromCharCode(0x200f) + String.fromCharCode(0x2060) + String.fromCharCode(0xfeff) + String.fromCharCode(0xfe0f) + ']');
  for (const f of ['lib/ui-card-header.js']) assert.doesNotMatch(read(f), bad, f);
});

test('desktop: a hub card opens with focus on its safe answer and gives focus back to the message box when it closes', () => {
  const app = read('app.js');
  const show = fnFrom(app, 'showQuestionModal');
  assert.match(show, /querySelector\('#question-cancel'\); if \(b && b\.focus\) b\.focus/, 'the fixed card focuses "No, leave it"');
  assert.ok(!/querySelector\('#question-submit'\); if \(b && b\.focus\) b\.focus/.test(show), 'never the yes button');
  // changed on purpose (confirm-card polish 2): the safe answer is listed first now; a card without the hub's yesLabel is an older one, safe answer last
  assert.match(show, /const b = data && data\.yesLabel \? all\[0\] : all\[all\.length - 1\]/, 'a choices-only card focuses its first ("leave it") option');
  assert.match(show, /if \(!Object\.keys\(questionOverlays\)\.length\) \{\s*const box = chatId \? document\.getElementById\('input-' \+ chatId\)/, 'focus returns to the chat input after the last card closes');
});

// the research card when today's limit is used up (onNoAnswer 'research-limit'): nothing starts, both variants of the wait line
// Easel 2026-11-29: plain wording
test('the research-limit wait line: "nothing starts. Research without your yes has reached today\'s limit; you can still say yes.", with the time left and with "Time is almost up"', () => {
  const T = Date.parse('2026-11-29T12:00:00.000Z');
  const card = { agent: 'hazel', kind: 'deep_research', waitSeconds: 120, askedAt: new Date(T).toISOString(), onNoAnswer: 'research-limit' };
  const at = (ms, c = card) => CH.headerModel(c, { lookupAgent: lookup, now: T + ms }).waitLine;
  const END = "nothing starts. Research without your yes has reached today's limit; you can still say yes.";
  // changed on purpose (batch 1, with the card polish): a full wait of 120 s reads as 2 minutes
  assert.strictEqual(at(0), "Hazel is waiting for your answer. If nobody answers within 2 minutes, " + END);
  assert.strictEqual(at(30000), "Hazel is waiting for your answer. If nobody answers within 90 seconds, " + END);
  assert.strictEqual(at(200000), "Hazel is waiting for your answer. Time is almost up: if nobody answers now, " + END);
  // no askedAt: the full wait (waitWords: 2 minutes; the countdown says 120 seconds)
  const { askedAt, ...noAsked } = card; void askedAt;
  assert.strictEqual(CH.headerModel(noAsked, { lookupAgent: lookup }).waitLine, "Hazel is waiting for your answer. If nobody answers within 2 minutes, " + END);
  // an approval card stays 'denied' whatever onNoAnswer says
  const ap = CH.headerModel({ agent: 'hazel', expiresAt: new Date(T + 60000).toISOString(), onNoAnswer: 'research-limit' }, { approval: true, lookupAgent: lookup, now: T }).waitLine;
  assert.match(ap, /it is denied\./);
});

// review r1: an unreadable research count has its own no-answer word: nothing starts, and the line says why
// Easel 2026-11-29: plain wording
test('the research-count wait line: "nothing starts.", with the full wait and with "Time is almost up"', () => {
  const T = Date.parse('2026-11-29T12:00:00.000Z');
  const card = { agent: 'hazel', kind: 'deep_research', waitSeconds: 120, askedAt: new Date(T).toISOString(), onNoAnswer: 'research-count' };
  const at = (ms, c = card) => CH.headerModel(c, { lookupAgent: lookup, now: T + ms }).waitLine;
  // changed on purpose (batch 1, with the card polish): a full wait of 120 s reads as 2 minutes
  assert.strictEqual(at(0), "Hazel is waiting for your answer. If nobody answers within 2 minutes, nothing starts.");
  assert.strictEqual(at(200000), "Hazel is waiting for your answer. Time is almost up: if nobody answers now, nothing starts.");
  const { askedAt, ...noAsked } = card; void askedAt;
  assert.strictEqual(CH.headerModel(noAsked, { lookupAgent: lookup }).waitLine, "Hazel is waiting for your answer. If nobody answers within 2 minutes, nothing starts.");
});

// ── confirm-card polish 2, Coder D (item 4): answer order, Decide later, one-hour words, wait line by the minute ─────────
const BEH2 = { request_id: 'b2', agent: 'hazel', agentDisplay: 'Hazel', kind: 'behaviour_change', choicesOnly: true, yesLabel: 'Turn on', reason: 'You asked.', reasonFrom: 'agent', waitSeconds: 600,
  questions: [{ question: 'Turn on check-ins?', options: [{ label: 'Leave as is' }, { label: 'Turn on' }] }] };

test('D-a: the safe answer comes first on a choices-only card (both pages) and the "If you press" lines find the go-ahead by yesLabel', () => {
  const m = CH.headerModel(BEH2, { lookupAgent: lookup });
  assert.strictEqual(m.more.confirmLine, 'If you press Turn on: Hazel goes ahead with it.', 'the go-ahead is the yesLabel, not options[0]');
  assert.strictEqual(m.more.cancelLine, 'If you press Leave as is: nothing changes.');
  // an older card without yesLabel keeps the first option as the go-ahead
  const old = CH.headerModel({ ...BEH2, yesLabel: undefined, questions: [{ question: 'Q?', options: [{ label: 'Turn on' }, { label: 'Leave as is' }] }] }, { lookupAgent: lookup });
  assert.strictEqual(old.more.confirmLine, 'If you press Turn on: Hazel goes ahead with it.');
  assert.strictEqual(old.more.cancelLine, 'If you press Leave as is: nothing changes.');
  // a connector card: Don't allow, then Allow
  const con = CH.headerModel({ ...BEH2, kind: 'connector_access', yesLabel: 'Allow', questions: [{ question: 'Q?', options: [{ label: "Don't allow" }, { label: 'Allow' }] }] }, { lookupAgent: lookup });
  assert.strictEqual(con.more.confirmLine, 'If you press Allow: Hazel goes ahead with it.');
  assert.strictEqual(con.more.cancelLine, "If you press Don't allow: nothing changes.");
  const d = desktop();
  d.ctx.show(BEH2, 'chat-1');
  assert.deepStrictEqual(d.doc.querySelectorAll('.question-option').map((b) => b.dataset.label), ['Leave as is', 'Turn on']);
  const p = phone();
  p.ctx.show(BEH2);
  assert.deepStrictEqual(p.messages.querySelector('.qopts').children.map((b) => b.querySelector('strong').textContent), ['Leave as is', 'Turn on']);
  // the field travels from the event to the card on both pages
  for (const src of [app, mob]) assert.match(fnFrom(src, 'cardHeaderFields'), /'yesLabel'/);
  // server: the hub names the go-ahead only on a choices-only card, and never from an agent's own ask_user input
  const sdk = read('lib/sdk-chat.js');
  assert.match(sdk, /delete a\.yesLabel;/);
  assert.match(sdk, /\.\.\.\(choicesOnly && typeof args\.yesLabel === 'string' && options\.includes\(args\.yesLabel\) \? \{ yesLabel: args\.yesLabel \} : \{\}\)/);
  for (const re of [/options: \['Leave as is', yesLabel\], yesLabel, header: 'Changes to how agents behave'/, /options: \['Leave as is', yesLabel\], yesLabel, header: 'Model suggestion'/, /options: \['Leave as is', yesLabel\], yesLabel, header: 'Team lines'/, /options: \[other, yesLabel\], yesLabel, header: 'Data connector access'/]) assert.match(sdk, re);
  assert.match(sdk, /answer === yesLabel/);
});

test('D-b: desktop approval: "Decide later" under the three answers folds the card to one line with Open; it never answers; the phone keeps its own', () => {
  const ev = { id: 'a1', agent: 'hazel', agentDisplay: 'Hazel', cls: 'write_outside', summary: 'Write /tmp/x', expiresAt: new Date(Date.now() + 605000).toISOString() };
  const d = desktop();
  d.ctx.upsert(ev);
  const card = d.doc.querySelector('.approval-card');
  const later = card.querySelector('.approval-later');
  assert.strictEqual(later.textContent, 'Decide later');
  assert.deepStrictEqual(card.children.map((c) => c.className).slice(-3), ['approval-actions', 'approval-later-row', 'approval-folded'], 'under the three answers');
  assert.deepStrictEqual(card.querySelector('.approval-actions').children.map((c) => c.className), ['deny', 'allow-1h', 'approve'], 'the three answers stay three');
  assert.strictEqual(card.querySelector('.approval-folded').querySelector('span').textContent, 'Hazel needs your approval');
  assert.strictEqual(card.querySelector('.approval-open').textContent, 'Open');
  assert.ok(!card.classList.contains('folded'));
  later.click();
  assert.ok(card.classList.contains('folded'), 'folded');
  assert.strictEqual(d.fetches.length, 0, 'never answers');
  card.querySelector('.approval-open').click();
  assert.ok(!card.classList.contains('folded'), 'Open reopens it');
  assert.strictEqual(d.fetches.length, 0);
  // the countdown and the expiry keep running while it is folded: nothing in the fold code stops the wait line's or the page's timers
  const fold = app.slice(app.indexOf('"Decide later" never answers'), app.indexOf('const stack = approvalStack();'));
  assert.ok(!/clearInterval|answerApproval|removeApproval|fetch/.test(fold), 'folding only toggles a class');
  // CSS: folded hides everything but the one line; the quiet button is text-like
  const css = read('index.html');
  assert.match(css, /\.approval-card\.folded > :not\(\.approval-folded\) \{ display: none; \}/);
  assert.match(css, /\.approval-card\.folded > \.approval-folded \{ display: flex; \}/);
  assert.match(css, /\.approval-later \{ background: none; border: 0;/);
  // the phone: Decide later stays what it was (hides the sheet), no desktop fold on the phone
  assert.match(read('mobile.js'), /sheet\.querySelector\('\.later'\)\.addEventListener\('click', \(\) => \{ approvalsHidden = true; paintApprovals\(\); \}\);/);
  assert.doesNotMatch(read('mobile.js'), /approval-folded/);
});

test('D-c: Stop all says what it means in the hub\'s words', () => {
  const src = read('lib/settings-tool.js');
  assert.ok(src.includes("meaning: 'Everything your agents are doing stops now: answers being written, background work and research. Nothing new starts until you press Resume.'"));
  assert.ok(!src.includes('Every running turn, worker, job and research run stops'));
});

test('D-d: an approval card drops the separate "expires in" line on both pages and keeps only the expired state', () => {
  for (const src of [app, mob]) {
    assert.ok(!/expires in/.test(fnFrom(src, 'approvalCountdown')), 'no "expires in"');
    assert.ok(!src.includes('`expires in '));
    const body = fnFrom(src, 'approvalCountdown');
    assert.match(body, /'expired: not done'/);
  }
  const run = (src) => { const ctx = vm.createContext({ Date, Number }); vm.runInContext(fnFrom(src, 'approvalCountdown') + '\nthis.f = approvalCountdown;', ctx); return ctx.f; };
  for (const src of [app, mob]) {
    const f = run(src);
    assert.strictEqual(f(new Date(Date.now() + 600000).toISOString()), '', 'time left is the wait line\'s');
    assert.strictEqual(f(new Date(Date.now() - 1000).toISOString()), 'expired: not done');
    assert.strictEqual(f(undefined), '');
  }
  // the wait line of an approval: by the whole minute, rounded down, "in"; a question card keeps "within"
  const T = Date.parse('2026-11-29T12:00:00.000Z');
  const wait = (ms, extra) => CH.headerModel({ id: 'a', agent: 'hazel', cls: 'admin', expiresAt: new Date(T + ms).toISOString(), ...extra }, { approval: true, lookupAgent: lookup, now: T }).waitLine;
  assert.strictEqual(wait(3599000), 'Hazel is waiting for your answer. If nobody answers in 59 minutes, it is denied.');
  assert.strictEqual(wait(3540000), 'Hazel is waiting for your answer. If nobody answers in 59 minutes, it is denied.');
  assert.strictEqual(wait(3539000), 'Hazel is waiting for your answer. If nobody answers in 58 minutes, it is denied.');
  assert.strictEqual(wait(60000), 'Hazel is waiting for your answer. If nobody answers in 1 minute, it is denied.');
  assert.strictEqual(wait(59000), 'Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.');
  assert.strictEqual(wait(1000), 'Hazel is waiting for your answer. If nobody answers in less than a minute, it is denied.');
});

test('D-e: the one-hour button names its kind on both pages, from one table; the send title says outside this computer', () => {
  const want = { write_outside: 'Approve writing outside its folders for 1 hour', send: 'Approve sending outside this computer for 1 hour', admin: 'Approve its admin actions for 1 hour', destroy: 'Approve deleting and overwriting for 1 hour', money: 'Approve payments for 1 hour', something_else: 'Approve this kind for 1 hour' };
  for (const [cls, button] of Object.entries(want)) {
    assert.strictEqual(CH.approvalKind(cls).button, button, cls);
    const d = desktop();
    d.ctx.upsert({ id: 'k-' + cls, agent: 'hazel', agentDisplay: 'Hazel', cls, summary: 's', expiresAt: new Date(Date.now() + 300000).toISOString() });
    assert.strictEqual(d.doc.querySelector('.allow-1h').textContent, button, 'desktop ' + cls);
    const p = phone();
    const sheet = p.doc.body.appendChild(p.doc.createElement('dialog')); sheet.id = 'approval-sheet';
    p.ctx.render(sheet, { id: 'k-' + cls, agent: 'hazel', cls, summary: 's', expiresAt: new Date(Date.now() + 300000).toISOString() }, 0);
    assert.strictEqual(sheet.querySelector('.ok1h').textContent, button, 'phone ' + cls);
  }
  assert.strictEqual(CH.approvalKind('write_outside').label, 'write outside its folders');
  assert.strictEqual(CH.approvalKind('send').label, 'send something outside this computer');
  assert.strictEqual(CH.approvalKind('admin').label, "change your Maestro's data / another agent");
  assert.strictEqual(CH.approvalKind('destroy').label, 'destructive action');
  assert.strictEqual(CH.approvalKind('money').label, 'move money');
  // the title (send)
  const d = desktop();
  d.ctx.upsert({ id: 's1', agent: 'hazel', agentDisplay: 'Hazel', cls: 'send', summary: 's', expiresAt: new Date(Date.now() + 300000).toISOString() });
  assert.deepStrictEqual(texts(d.doc.querySelector('.approval-card'), '.cch-asking'), ['Hazel wants to send something outside this computer']);
  // What is this? uses the same words
  assert.strictEqual(CH.headerModel({ id: 'x', agent: 'hazel', cls: 'money' }, { approval: true }).more.undoLine, 'Approve once lets this one action run; it is not remembered. Approve payments for 1 hour also lets Hazel do this kind of action for the next hour.');
  // a module card has no one-hour button; the toast stays
  assert.match(read('mobile.js'), /toast\(decision === 'allow' \? \(remember === '1h' \? 'Approved for 1 hour' : 'Approved'\) : 'Denied'\)/);
  assert.match(app, /'Approved for 1 hour'/);
  // the button may wrap, never wider than the card (both pages)
  assert.match(read('index.html'), /\.approval-actions \.allow-1h \{[^}]*max-width: 100%; white-space: normal; overflow-wrap: anywhere;/);
  assert.match(read('mobile.html'), /#approval-sheet \.abtns \.ok1h \{[^}]*max-width: 100%; white-space: normal; overflow-wrap: anywhere;/);
});
