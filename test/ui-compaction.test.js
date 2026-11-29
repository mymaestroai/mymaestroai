'use strict';
// Source-level checks for the browser side of agent-authored context compression: the
// "Context compression" section on the agent settings page (GET/PUT /api/agents/<name>/compaction,
// POST .../compaction/run), the context line and compaction_start / compaction_end notices in
// desktop chats, and the mobile "Compress now" menu item. Offline: the pages are read as text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('index.html');
const app = read('app.js');
const mhtml = read('mobile.html');
const mjs = read('mobile.js');
const sw = read('sw.js');

// removed (P4-2): the two 'agent settings: ... Context compression' tests pinned the old page's compaction section (mode and threshold selects, status lines, Save /
// Compress now / Done-read-the-brief, the context-window input, GET / PUT / POST run on /api/agents/<name>/compaction, the 5 s poll). The card's Memory rows
// (OPT-0040 mode, 0041 threshold, 0042 window, 0043 / 0044 status lines, 0833 Compress now) are tested in test/ui-agent-card.test.js and ui-agent-card-more.test.js.
// Not on the card (no test to port): the "assisted" mode's long label, the local-model hint, the 5 s poll with its "Done, read the brief" button.

test('desktop: a context line under each solo chat toolbar from the first reading on, fetched on open and after turn_end', () => {
  assert.ok(app.includes('<div class="compaction-line" id="compaction-line-${chatId}" style="display:none"'), 'line element per chat');
  assert.ok(app.indexOf('id="compaction-line-${chatId}"') > app.indexOf('id="recall-btn-${chatId}"') && app.indexOf('id="compaction-line-${chatId}"') < app.indexOf('<div class="messages" id="messages-${chatId}"></div>'), 'between the toolbar and the messages');
  assert.ok(app.includes('filesApi(`/api/agents/${encodeURIComponent(chat.agent)}/compaction`)'), 'GET compaction');
  assert.match(app, /renderSoloChatPanel\(chatId\);[\s\S]{0,260}compactionRefresh\(chatId\);/, 'fetched once when a chat opens (on screen or in the background)');
  assert.match(app, /function onHubTurnEnd\(ev\) \{[\s\S]{0,400}setTimeout\(\(\) => compactionRefresh\(c\.id\), 3500\);/, 'and after turn_end for that agent, once the hub has recorded the size');
  assert.ok(app.includes("if (!d || (!pct && !tokens)) { el.style.display = 'none'; el.textContent = ''; return; }"), 'hidden only until the first reading (no 50% floor)');
  // tidy-names: the line says "memory tidying" and "tidying its memory…" (was "compression" / "writing the brief…"); one name for the activity everywhere a person reads it
  assert.ok(app.includes('el.textContent = `context ${pct}%${size}${mode}${d.running ? \' · tidying its memory…\' : \'\'}`;'), 'status line "context 14% · 141K of 1M tokens · memory tidying: on at 90%"');
  assert.ok(app.includes("const mode = !d.mode ? '' : d.mode === 'off' ? ' · memory tidying: off' : ` · memory tidying: ${compactionModeLabel(d.mode)} at ${at}%`;"), 'mode and threshold');
  assert.match(app, /function updateContextHealth\(chatId, data\) \{[\s\S]{0,800}renderCompactionLine\(chatId, chat\.compaction\);/, 'live context_health readings move the line during a turn');
  assert.ok(html.includes('.compaction-line {') && html.includes('.compaction-line.hot'), 'styled');
});

test('phone: the chat header shows "N% context" from the compaction GET and the stream\'s live readings', () => {
  const mhtml = read('mobile.html');
  const mjs = read('mobile.js');
  assert.ok(mhtml.includes('<span class="sub" id="chat-ctx" hidden></span>') && mhtml.includes('#chat-ctx.hot'), 'header element + style');
  assert.ok(mjs.includes('el.textContent = `${pct}% context`;'), 'label');
  assert.match(mjs, /fillModelPick\(\); fillEffortPick\(\);\s*\n\s*paintCtx\(\); refreshCtx\(name\);/, 'on open');
  assert.match(mjs, /function onTurnEnd\(ev\) \{[\s\S]{0,400}setTimeout\(\(\) => refreshCtx\(ev\.agent\), 3500\);/, 'after each turn, once the hub has recorded the size');
  assert.ok(mjs.includes("case 'context_health': noteCtxReading(rec.agent, g); break;"), 'live during the reply');
});

test('desktop: compaction_start / compaction_end on the hub EventSource become system notices in that agent\'s chat', () => {
  assert.ok(app.includes("source.addEventListener('compaction_start', e => { const ev = parse(e); if (ev) onCompactionStart(ev); });"), 'compaction_start');
  assert.ok(app.includes("source.addEventListener('compaction_end', e => { const ev = parse(e); if (ev) onCompactionEnd(ev); });"), 'compaction_end');
  // tidy-names: "tidying its memory" start, "✓ Memory tidied" end (was "writing its working brief" / "✓ brief written"); the end replaces the start banner (settleCompactionNotice)
  // tidy-followups: the start banner is the same for every mode (no "(notes only)" suffix); the mode words stay in the agent card / Settings
  assert.ok(app.includes("appendSystemNotice(chat.id, `⚙ ${who} is tidying its memory…`, 'working');"), 'start notice');
  assert.ok(app.includes("else settleCompactionNotice(chat, ev.reset ? '✓ Memory tidied, fresh session started' : '✓ Memory tidied', 'complete');"), 'end notice, with reset');
  assert.ok(app.includes("settleCompactionNotice(chat, `⚠ memory tidying failed: ${ev.error || 'unknown error'}`, 'failed');"), 'failure notice');
  assert.match(app, /function onCompactionStart\(ev\) \{\s*\n\s*const chat = findSoloChat\(ev\.agent\);/, 'routed to that agent\'s open chat');
  // compaction_progress { agent, part, parts }: the same notice line is updated, not five appended.
  assert.ok(app.includes("source.addEventListener('compaction_progress', e => { const ev = parse(e); if (ev) onCompactionProgress(ev); });"), 'compaction_progress');
  assert.ok(app.includes('const text = `⚙ ${who} is extracting slice ${ev.part} of ${ev.parts}…`;'), 'progress text');
  assert.ok(app.includes('chat.compactionNotice = appendSystemNotice(chat.id, `⚙ ${who} is tidying its memory'), 'the start notice is kept');
  assert.ok(app.includes('if (chat.compactionNotice && chat.compactionNotice.isConnected) chat.compactionNotice.textContent = text;'), 'updated in place');
  assert.ok(app.includes("const COMPACTION_MODE_LABEL = { off: 'off', dry: 'notes only', on: 'on', assisted: 'assisted' };"), 'assisted labelled ("dry run" is now "notes only")');
});

test('mobile: the same notices in the open chat, and a chat-only Compress now menu item that confirms and POSTs run', () => {
  assert.ok(mhtml.includes('<button id="menu-compact" class="chat-only">&#x2699; Tidy memory now</button>'), 'menu item, chat only (tidy-names: was "Compress now")');
  assert.ok(mjs.includes("$('menu-compact').addEventListener('click', compressNow);"), 'wired');
  assert.ok(mjs.includes("on('compaction_start', onCompactionStart);") && mjs.includes("on('compaction_end', onCompactionEnd);"), 'the two events');
  assert.ok(mjs.includes('if (!ev || !chatOpenFor(ev.agent)) return;'), 'only the open chat');
  // tidy-names: same wording as the desktop; the end note replaces the start note (settleCompactionNote)
  // tidy-followups: the start banner is the same for every mode (no "(notes only)" suffix)
  assert.ok(mjs.includes("addNote(`⚙ ${displayName(ev.agent)} is tidying its memory…`);"), 'start note');
  assert.ok(mjs.includes("else settleCompactionNote(ev.agent, ev.reset ? '✓ Memory tidied, fresh session started' : '✓ Memory tidied');"), 'end note');
  assert.ok(mjs.includes("settleCompactionNote(ev.agent, `⚠ memory tidying failed: ${ev.error || 'unknown error'}`);"), 'failure note');
  assert.ok(mjs.includes("on('compaction_progress', onCompactionProgress);"), 'compaction_progress');
  assert.ok(mjs.includes('const text = `⚙ ${displayName(ev.agent)} is extracting slice ${ev.part} of ${ev.parts}…`;'), 'progress text');
  assert.ok(mjs.includes('if (compactionNote && compactionNote.isConnected && compactionNote.dataset.agent === ev.agent) compactionNote.textContent = text;'), 'the same note line updated in place');
  assert.ok(mjs.includes("const COMPACTION_MODE_LABEL = { off: 'off', dry: 'notes only', on: 'on', assisted: 'assisted' };"), 'assisted labelled ("dry run" is now "notes only")');
  assert.ok(mjs.includes("if (!current) { toast('Open an agent\\'s chat first'); return; }"), 'needs an open chat');
  assert.match(mjs, /if \(!confirm\(`Tidy memory now\?[\s\S]*?api\(`\/api\/agents\/\$\{encodeURIComponent\(agent\)\}\/compaction\/run`, \{ method: 'POST'/, 'confirm, then POST run through api() so a 401 goes to login');
  assert.ok(mjs.includes('api(`/api/agents/${encodeURIComponent(agent)}/compaction`)'), 'reads the mode first so the confirm says what will happen');
});

// tidy-names: the start banner ("… is tidying its memory…") must be gone when the end banner ("✓ Memory tidied") or the failure note is drawn,
// on both pages, including after a redraw of the chat (a reload or a history redraw empties the chat, so the held banner is no longer on screen).
// The page code is cut out of the source and run against a tiny stand-in for the chat's DOM.
function fakeHost() {
  const kids = [];
  const mkEl = () => { const el = { className: '', textContent: '', dataset: {}, isConnected: true, remove() { const i = kids.indexOf(el); if (i >= 0) kids.splice(i, 1); el.isConnected = false; } }; kids.push(el); return el; };
  return {
    kids, mkEl,
    querySelectorAll: (sel) => { const m = /^\[data-compaction="(\w+)"\]$/.exec(sel); return kids.filter((k) => m && k.dataset.compaction === m[1]); },
    redraw() { for (const k of kids.splice(0)) k.isConnected = false; },   // the chat is emptied and drawn again from history
    texts: () => kids.map((k) => k.textContent),
  };
}
const sliceOf = (src, from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, `${from} … ${to} found`); return src.slice(a, b); };

function desktopPage() {
  const host = fakeHost();
  const chat = { id: 'c1', agent: 'harbor', display: 'Harbor', compactionNotice: null, compaction: null };
  const code = sliceOf(app, '    function onCompactionStart(ev) {', '    let hubEventSource = null;');
  const make = new Function('findSoloChat', 'capName', 'appendSystemNotice', 'document', 'compactionRefresh', 'renderCompactionLine',
    `${code}\nreturn { onCompactionStart, onCompactionProgress, onCompactionEnd };`);
  const api = make(() => chat, (n) => n, (id, text, variant) => { const el = host.mkEl(); el.textContent = text; el.className = `system-notice notice-${variant}`; return el; },
    { getElementById: () => host }, () => {}, () => {});
  return { host, chat, ...api };
}
function phonePage() {
  const host = fakeHost();
  const code = sliceOf(mjs, 'let compactionNote = null;', 'async function compressNow() {');
  const make = new Function('chatOpenFor', 'addNote', 'bubbleHost', 'displayName', 'scrollChat', 'compactionModeLabel',
    `${code}\nreturn { onCompactionStart, onCompactionProgress, onCompactionEnd };`);
  const api = make(() => true, (text) => { const el = host.mkEl(); el.textContent = text; return el; }, () => host, (n) => n, () => {}, (m) => m);
  return { host, ...api };
}

for (const [page, make] of [['desktop', desktopPage], ['phone', phonePage]]) {
  test(`${page}: the start banner is gone when compaction_end draws "✓ Memory tidied" (one banner, replaced in place)`, () => {
    const p = make();
    p.onCompactionStart({ agent: 'harbor', mode: 'on' });
    assert.deepStrictEqual(p.host.texts(), ['⚙ harbor is tidying its memory…'.replace('harbor', page === 'desktop' ? 'Harbor' : 'harbor')]);
    p.onCompactionEnd({ agent: 'harbor', ok: true, reset: false });
    assert.deepStrictEqual(p.host.texts(), ['✓ Memory tidied'], 'only the end banner is left');
    assert.ok(!p.host.texts().some((t) => /tidying its memory…/.test(t)));
  });
  test(`${page}: a notes-only run reads like every other run (no "(notes only)"), and its end replaces it too; a reset run says the session started fresh`, () => {
    const p = make();
    p.onCompactionStart({ agent: 'harbor', mode: 'dry' });
    // tidy-followups: the banner no longer carries the mode
    assert.match(p.host.texts()[0], /is tidying its memory…$/);
    assert.ok(!/notes only/.test(p.host.texts()[0]));
    p.onCompactionEnd({ agent: 'harbor', ok: true, reset: false });
    assert.deepStrictEqual(p.host.texts(), ['✓ Memory tidied']);
    p.onCompactionStart({ agent: 'harbor', mode: 'on' });
    p.onCompactionEnd({ agent: 'harbor', ok: true, reset: true });
    assert.deepStrictEqual(p.host.texts(), ['✓ Memory tidied', '✓ Memory tidied, fresh session started']);
  });
  test(`${page}: a failed or postponed run also replaces the start banner`, () => {
    for (const [ev, want] of [[{ ok: false, error: 'the model refused' }, '⚠ memory tidying failed: the model refused'], [{ busy: true, error: 'the agent stayed busy' }, '⏸ memory tidying postponed: the agent stayed busy']]) {
      const p = make();
      p.onCompactionStart({ agent: 'harbor', mode: 'on' });
      p.onCompactionEnd({ agent: 'harbor', ...ev });
      assert.deepStrictEqual(p.host.texts(), [want]);
    }
  });
  test(`${page}: after a chat redraw the end banner stands alone, and a start banner the page lost track of is removed`, () => {
    const p = make();
    p.onCompactionStart({ agent: 'harbor', mode: 'on' });
    p.host.redraw();   // reload / history redraw: the banner on screen is gone
    p.onCompactionEnd({ agent: 'harbor', ok: true, reset: false });
    assert.deepStrictEqual(p.host.texts(), ['✓ Memory tidied']);
    // a second start banner that is still in the chat but no longer the one the page holds (e.g. an assisted run's progress line drawn again)
    const q = make();
    q.onCompactionStart({ agent: 'harbor', mode: 'on' });
    q.onCompactionStart({ agent: 'harbor', mode: 'on' });
    assert.strictEqual(q.host.texts().length, 2);
    q.onCompactionEnd({ agent: 'harbor', ok: true, reset: false });
    assert.deepStrictEqual(q.host.texts(), ['✓ Memory tidied'], 'no "tidying…" banner is left behind');
  });
}

test('the labels people read for the memory-tidying turn: busy line, turn card, resume turn (desktop, phone, shared modules, hub activity)', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mjs], ['lib/ui-auto-turns.js', read('lib/ui-auto-turns.js')], ['lib/ui-chat-view.js', read('lib/ui-chat-view.js')]]) {
    assert.ok(!/Resuming after compression|Resumed after compression'/.test(src.replace(/\[Resumed after compression[^\]]*\]/g, '')), `${name}: no old label`);
  }
  assert.ok(app.includes("case 'task': return o.label === 'context compression' ? 'Tidying its memory' :") && mjs.includes("case 'task': return o.label === 'context compression' ? 'Tidying its memory' :"), 'busy line');
  assert.ok(app.includes("label: 'Back after tidying its memory' }") && mjs.includes("label: 'Back after tidying its memory' }"), 'resume turn');
  assert.strictEqual(require('../lib/hub-events').activityOf({ kind: 'task', from: 'hub', label: 'context compression' }), 'tidying its memory');
  assert.strictEqual(require('../lib/hub-events').activityOf({ kind: 'task', from: 'hub', label: 'something else' }), 'working');
});

test('service worker cache bumped to v18', () => {
  assert.ok(sw.includes("const VERSION = 'hub-mobile-v160';"));
});
