'use strict';
// Simple mode on the phone: lines that name the task (the easel spec). The run line and the working line say "“<title>” for <Agent>",
// a press opens Tasks at that task, "✓ Memory tidied" is not shown, the working line carries a Stop (a hub turn asks first), and the
// wide layout keeps the 'Talking to' pill. Source is read from mobile.js / mobile.html; pure parts are cut out and run with stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/ui-chat-view');

const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
const cut = (from, to) => { const a = js.indexOf(from); assert.ok(a >= 0, from); const b = js.indexOf(to, a + from.length); assert.ok(b > a, to); return js.slice(a, b); };
const nameOf = (n) => ({ maestro: 'Maestro', beacon: 'Beacon' })[n] || n;

// ── the words ──
test('the words: working line and run line name the task, curly quotes and the middle dot', () => {
  const o = { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: Weekly household plan' };
  assert.strictEqual(V.chatViewTaskBusyText(o, nameOf), 'Working on “Weekly household plan” for Maestro');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'schedule', from: 'Daily digest' }, nameOf), 'Working on “Daily digest”');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'task', from: 'hub' }, nameOf), null, 'no title: today\'s words');
  const k = V.chatViewRunKindOf({ ...o, handOffId: 'ho-7' });
  const run = { role: 'hidden_run', ts: '2026-11-29T16:58:00.000Z', last_ts: '2026-11-29T16:59:00.000Z', turns: 0, kinds: [] };
  V.chatViewRunAdd(run, k.kind, k.from, run.ts, 'T1', k);
  assert.strictEqual(V.chatViewTaskRunText(run, nameOf, '11:58–11:59 AM'), '“Weekly household plan” for Maestro · 11:58–11:59 AM');
  assert.strictEqual(V.chatViewRunTarget(run), 'ho-7');
  // the phone's run line uses the helper with its own display-name function and its own time text
  const r = cut('const words = () => {', 'const setOpen = ');
  assert.match(r, /chatViewTaskRunText\(wrap\._run, displayName, p\.when\)/);
  assert.match(r, /wrap\.hidden = text == null/, 'null: no line');
  // the working line
  assert.match(js, /chatViewTaskBusyText\(o\.origin, displayName\) : null;/);
  assert.match(js, /text: named \|\| chatViewBusyText\(o\.origin, s\.activity, displayName\)/);
});

// ── 6th argument at each chatViewRunAdd call ──
test('every chatViewRunAdd call outside the helpers passes the 6th argument (the chatViewRunKindOf result)', () => {
  const helperEnd = js.indexOf('function chatViewRunAdd(');
  const calls = [...js.matchAll(/chatViewRunAdd\(([^;\n]*)\);/g)].filter((m) => m.index > helperEnd + 2000 && !/^run, kind/.test(m[1]));
  assert.ok(calls.length >= 2, 'the two live-run sites');
  for (const m of calls) assert.match(m[1], /^\w+, k\.kind, k\.from, ts, ev\.turnId, k$/, m[0]);
  assert.match(js, /const k = chatViewRunKindOf\(ev\.origin\);/);
});

// ── Tasks at the task: the focus id ──
function showHarness({ tasksFocus = true } = {}) {
  const src = cut('let tasksFocusNext = null;', 'function hashFor(');
  const opens = [], focuses = [];
  const els = {};
  const $ = (id) => (els[id] = els[id] || { classList: { toggle() {}, remove() {} } });
  const TasksView = { open: (c, o) => opens.push(o), close() {}, ...(tasksFocus ? { focus: (id) => focuses.push(id) } : {}) };
  const f = new Function('$', 'TasksView', 'voiceHintSync', 'renderAgents', 'renderActivity', 'loadActivityExtras', 'updateDots', 'forYouPaint', 'hubMe', 'agentByName', 'navigate0',
    `let screen = 'chat', actUnseen = 0, voiceCall = null; const navigate = (n) => show(n); ${src}; return { openTasksAt, show, screenNow: () => screen };`)(
    $, TasksView, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, null, () => null, null);
  return { ...f, opens, focuses };
}
test('the focus id reaches TasksView.open (and TasksView.focus when Tasks is already open); no id: Tasks as today', () => {
  const h = showHarness();
  h.openTasksAt('ho-7');
  assert.strictEqual(h.opens.length, 1);
  assert.strictEqual(h.opens[0].focus, 'ho-7');
  assert.strictEqual(h.opens[0].phone, true);
  assert.deepStrictEqual(h.focuses, [], 'not open before: open() carries it');
  h.openTasksAt('ho-8');   // Tasks is open already
  assert.strictEqual(h.opens[1].focus, 'ho-8');
  assert.deepStrictEqual(h.focuses, ['ho-8']);
  h.openTasksAt(null);
  assert.ok(!('focus' in h.opens[2]), 'no id: the options are as today');
  h.show('chat'); h.show('tasks');
  assert.ok(!('focus' in h.opens[3]), 'the id is spent');
  // a Tasks view without focus(): nothing breaks
  const old = showHarness({ tasksFocus: false });
  old.openTasksAt('x'); old.openTasksAt('y');
  assert.strictEqual(old.opens.length, 2);
  // who passes which id
  assert.match(js, /openTasksAt\(chatViewRunTarget\(wrap\._run\)\)/, 'the run line');
  // changed: a scheduled task's own id (origin.taskId of a 'schedule' origin) is the target when there is no hand-off id
  assert.match(js, /openTasksAt\(o && o\.origin \? \(o\.origin\.handOffId \|\| o\.origin\.handOff \|\| \(o\.origin\.kind === 'schedule' && o\.origin\.taskId\) \|\| null\) : null\)/, 'the working line');
  assert.match(js, /typeof TasksView\.focus === 'function'/);
});

// ── no "✓ Memory tidied" in Simple; the live tidying turn is not counted ──
test('Simple: the finished tidying leaves no "✓ Memory tidied" line (live and reloaded); Advanced keeps it; the tidying state stays', () => {
  const src = cut('function settleCompactionNote(', 'async function compressNow');
  const run = (simple, ev) => {
    const notes = [], removed = [];
    const banner = { dataset: { agent: 'forge', compaction: 'run' }, isConnected: true, remove() { removed.push('banner'); }, textContent: '' };
    const f = new Function('simpleOn', 'chatOpenFor', 'bubbleHost', 'addNote', 'compactionDrawHeld', 'scrollChat', 'displayName', 'compactionNote0',
      `let compactionNote = compactionNote0; const compactionDone = new Map(); ${src}; return { onCompactionEnd };`)(
      () => simple, () => true, () => ({ querySelectorAll: () => [] }), (t) => { notes.push(t); return { dataset: {}, textContent: t }; }, () => {}, () => {}, (n) => n, banner);
    f.onCompactionEnd(ev);
    return { notes, banner, removed };
  };
  const simple = run(true, { agent: 'forge', ok: true });
  assert.deepStrictEqual(simple.notes, []);
  assert.deepStrictEqual(simple.removed, ['banner'], 'the "is tidying its memory" banner goes, nothing replaces it');
  assert.deepStrictEqual(run(true, { agent: 'forge', ok: true, reset: true }).notes, []);
  const adv = run(false, { agent: 'forge', ok: true });
  assert.strictEqual(adv.banner.textContent, '✓ Memory tidied');
  assert.strictEqual(run(false, { agent: 'forge', ok: true, reset: true }).banner.textContent, '✓ Memory tidied, fresh session started');
  assert.deepStrictEqual(simple.banner.textContent, '', 'untouched text');
  // a failure still shows in Simple
  assert.match(run(true, { agent: 'forge', ok: false, error: 'boom' }).banner.textContent, /memory tidying failed: boom/);
  // reloaded: the history draws skip the tidy line in Simple, still draw the held messages
const draws = js.split('\n').filter((l) => /addNote\((tidy|it)\.text\)/.test(l));
  assert.strictEqual(draws.length, 3, 'renderHistory twice, and the Advanced-only branch of the run line body');
  assert.strictEqual(draws.filter((l) => /if \(!\(typeof simpleOn === 'function' && simpleOn\(\)\)\) addNote/.test(l)).length, 2, 'renderHistory: guarded');
  assert.ok(!/addNote\(tidy\.text\); for \(const h of tidy\.held\) renderEntry\(list/.test(js), 'the run line body draws no tidy note');
  assert.match(js, /"Tidying its memory"|Tidying its memory/, 'the running state stays');
  // the live tidying turn (origin: task / context compression) is not counted into a Simple run
  assert.match(js, /const runEv = hiddenFromMain && !dup && !tidyOrigin && typeof simpleOn === 'function' && simpleOn\(\) \? ev : null;/);
  assert.match(js, /if \(hiddenFromMain && !dup\) runLive\(ev\);/, 'normal mode: counted at the start, as before');
  assert.match(js, /if \(endedAt === undefined && typeof simpleOn === 'function' && simpleOn\(\)\) return null;/);
  assert.match(js, /const tidyOrigin = !!ev\.origin && ev\.origin\.kind === 'task' && ev\.origin\.label === 'context compression'/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8'), /kind: 'task', from: 'hub', label: 'context compression'/, 'the origin the server gives that turn');
});

// ── one line while a hub task runs ──
test('Simple: the run line of a live hub turn is drawn when the turn ends, its range to the end time; normal mode counts at the start', () => {
  assert.match(js, /if \(t && t\.runEv && typeof simpleOn === 'function' && simpleOn\(\) && chatOpenFor\(t\.agent\) && viewNow\(\) === 'main'\)/);
  assert.match(js, /runLive\(t\.runEv, ev\.endedAt \|\| new Date\(\)\.toISOString\(\)\)/);
  const end = new Function(`${cut('function runLiveEnd(', '// A hub-started turn begins')}; return runLiveEnd;`)();
  const run = { ts: '2026-11-29T16:58:00.000Z', last_ts: '2026-11-29T16:58:00.000Z' };
  end(run, '2026-11-29T16:59:10.000Z');
  assert.strictEqual(run.last_ts, '2026-11-29T16:59:10.000Z');
  end(run, '2026-11-29T16:50:00.000Z');
  assert.strictEqual(run.last_ts, '2026-11-29T16:59:10.000Z', 'never narrowed');
  end(run, undefined);
  assert.strictEqual(run.last_ts, '2026-11-29T16:59:10.000Z');
});

// ── › and 44 px ──
test('the run line shows the "›" sign (as the desktop) and is at least 44 px tall in Simple', () => {
  assert.match(js, /head\.classList\.add\('run-line-tasks'\); chev\.textContent = '›'/);
  assert.match(js, /chev\.textContent = simple \? '›' : on \? '▾' : '▸'/);
  assert.ok(!/chev\.hidden = true/.test(js));
  assert.match(html, /html\.mm-simple \.run-line \{[^}]*min-height: 44px;/);
  assert.match(html, /html\.mm-simple \.chat-busy-words \{[^}]*min-height: 44px;/);
});

// ── Stop on the working line ──
function stopHarness({ own = false, origin = null, hub = true, prog = false, busy = true, turnId = 'T1', open = null, reply = { ok: true, stopped: true, turnId } } = {}) {
  const src = cut('async function stopRemoteTurn() {', '// ── Provider pacing');
  const calls = [], toasts = [], handlers = {};
  let focused = null, opened = false;
  const part = (id) => ({ id, focus() { focused = id; } });
  const parts = { '#stop-task-ask-text': { textContent: '' }, '#stop-task-ask-keep': part('stop-task-ask-keep'), '#stop-task-ask-yes': part('stop-task-ask-yes') };
  const dialog = {
    id: '', innerHTML: '', open: false, showModal() { this.open = true; opened = true; }, close() { this.open = false; (handlers.close || []).forEach((h) => h()); },
    setAttribute() {}, querySelector: (s) => parts[s] || null, addEventListener(t, f) { (handlers[t] = handlers[t] || []).push(f); }, getBoundingClientRect: () => ({ left: 0, right: 10, top: 0, bottom: 10 }),
  };
  let made = false;
  const document = { getElementById: () => (made ? dialog : null), createElement: () => { made = true; return dialog; }, body: { appendChild() {} }, activeElement: { focus() { calls.push('back-focus'); }, isConnected: true } };
  const o = origin ? { turnId, origin, hub, prog } : null;
  const api = async (url, opts) => { if (!opts || !opts.body) { calls.push(['api', url]); return { ok: true, json: async () => ({ agents: { forge: { busy: true, turnId: 'T9' } } }) }; } calls.push(['api', url, JSON.parse(opts.body)]); return { ok: true, json: async () => reply }; };
  // the page's dialog guard: a layer per open dialog, closed through the close the page registered (what Back does)
  const layers = [];
  const dialogGuard = { open: (el, opts) => { layers.push({ el, close: opts && opts.close }); return {}; }, closed: (el) => { const i = layers.findIndex((l) => l.el === el); if (i >= 0) layers.splice(i, 1); } };
  const openTurns = open || {};
  const f = new Function('current0', 'ownTurnFor', 'stopOwnTurn0', 'currentTurnOrigin', 'isBusy', 'chatViewTaskTitle', 'displayName', 'document', 'api', 'toast', 'setLive', 'paintStatus', 'paintChatStatus', 'confirmCard', 'voiceStopPlayback', 'dialogGuard', 'openTurns', 'monoNow', 'live', 'recLine',
    `let current = current0; const stopOwnTurn = stopOwnTurn0; ${src}; ${cut('const stopFetched = {};', 'function markUnread(')}; return { busyStopPress, stopRemoteTurn };`)(
    'forge', () => own, (a) => calls.push(['own', a]), () => o, () => busy, V.chatViewTaskTitle, nameOf, document, api, (t) => toasts.push(t), () => {}, () => {}, () => {}, () => { calls.push('window.confirm'); return true; }, () => {}, dialogGuard, openTurns, () => 5000, {}, () => null);   // confirmCard stands for the header's question; recLine (the recommendation line) has its own test
  const click = async (id) => { const el = parts[`#${id}`]; for (const h of handlers.click || []) await h({ target: { closest: () => el } }); };
  const key = async (t) => { for (const h of handlers[t] || []) await h({ preventDefault() {} }); };
  return { f, calls, toasts, parts, dialog, click, key, focused: () => focused, opened: () => opened, handlers, layers };
}
const TASK = { kind: 'hand_off', from: 'maestro', label: 'Hand-off from maestro: Weekly household plan' };

test('Stop on the working line: a hub turn asks first (title words, Keep working first and focused), then stops through /api/chat/stop', async () => {
  const h = stopHarness({ origin: TASK });
  const p = h.f.busyStopPress({ focus() {} });
  await Promise.resolve();
  assert.strictEqual(h.parts['#stop-task-ask-text'].textContent, 'Stop “Weekly household plan”?');
  assert.ok(h.opened() && h.dialog.open, 'an in-page dialog, not window.confirm');
  assert.strictEqual(h.focused(), 'stop-task-ask-keep', 'default focus: Keep working');
  assert.deepStrictEqual(h.calls, [], 'nothing stopped yet');
  await h.click('stop-task-ask-yes');
  await p;
  assert.deepStrictEqual(h.calls, [['api', '/api/chat/stop', { agent: 'forge', turnId: 'T1' }]], 'the confirmed stop: bound to the turn the page saw');
  assert.ok(!h.calls.includes('window.confirm'));
  assert.deepStrictEqual(h.toasts, ['Forge stopped'.replace('Forge', 'forge')]);
  // the dialog's words and order
  assert.match(js, /<button type="button" id="stop-task-ask-keep">Keep working<\/button><button type="button" id="stop-task-ask-yes" class="go">Stop<\/button>/);
  // changed on purpose (batch 1): the button contrast work gives the phone's red buttons the darker fill
  assert.match(html, /dialog \.btns button\.go \{ background: var\(--error-fill\); color: var\(--on-error\); \}/, 'the Stop button is red');
});
test('Stop on the working line: Keep working, Escape and the backdrop all keep the task; a title-less task says "Stop this task?"', async () => {
  for (const how of ['keep', 'escape', 'backdrop']) {
    const h = stopHarness({ origin: { kind: 'consultation', from: 'beacon' } });
    const p = h.f.busyStopPress(null);
    await Promise.resolve();
    assert.strictEqual(h.parts['#stop-task-ask-text'].textContent, 'Stop this task?');
    if (how === 'keep') await h.click('stop-task-ask-keep');
    else if (how === 'escape') await h.key('cancel');
    else for (const f of h.handlers.click) await f({ target: h.dialog, clientX: -5, clientY: -5 });
    await p;
    assert.deepStrictEqual(h.calls.filter((c) => Array.isArray(c) && c[0] === 'api'), [], `${how}: no stop`);
  }
  // a second press while it is open opens no second question
  const h = stopHarness({ origin: TASK });
  const p1 = h.f.busyStopPress(null);
  await Promise.resolve();
  assert.strictEqual(await h.f.busyStopPress(null), undefined);
  await h.key('cancel'); await p1;
});
test('Stop on the working line: the person\'s own turn stops at once; a turn with no known origin asks (it used to stop at once)', async () => {
  const own = stopHarness({ own: true, origin: TASK });
  await own.f.busyStopPress(null);
  assert.deepStrictEqual(own.calls, [['own', 'forge']]);
  // changed from before: an unknown origin is not positively the person's own turn, so the question is asked
  const none = stopHarness({ origin: null });
  const pn = none.f.busyStopPress(null);
  await Promise.resolve();
  assert.ok(none.opened(), 'the question opens');
  assert.strictEqual(none.parts['#stop-task-ask-text'].textContent, 'Stop this task?');
  assert.deepStrictEqual(none.calls, [], 'nothing stopped before the answer');
  await none.click('stop-task-ask-yes'); await pn;
  // after the answer: no turn id known, so NO stop is sent; the page asks the hub which turn runs and says to press again
  assert.deepStrictEqual(none.calls, [['api', '/api/agents/status']], 'no turn known: no stop request, the current turn is read instead');
  assert.deepStrictEqual(none.toasts, ['Press Stop again to stop this reply.']);
  // Keep working on an unknown turn stops nothing
  const keep = stopHarness({ origin: null });
  const pk = keep.f.busyStopPress(null);
  await Promise.resolve();
  await keep.click('stop-task-ask-keep'); await pk;
  assert.deepStrictEqual(keep.calls.filter((c) => Array.isArray(c) && c[0] === 'api'), []);
  // a program's folded turn is a hub turn too
  const prog = stopHarness({ origin: { kind: 'user' }, hub: false, prog: true });
  const p = prog.f.busyStopPress(null);
  await Promise.resolve();
  assert.strictEqual(prog.parts['#stop-task-ask-text'].textContent, 'Stop this task?');
  await prog.click('stop-task-ask-yes'); await p;
  assert.strictEqual(prog.calls.filter((c) => Array.isArray(c) && c[0] === 'api').length, 1);
  // the header's Stop keeps its own window.confirm (normal mode untouched)
  const hdr = stopHarness({ origin: TASK });
  await hdr.f.stopRemoteTurn();
  assert.ok(hdr.calls.includes('window.confirm'));
});
test('Stop asks with the same title as the computer for every origin (chatViewTaskTitle), a Build Team label included', async () => {
  const BT = { kind: 'build_team', from: 'beacon', label: 'Garden shed plan' };
  for (const [origin, want] of [[TASK, 'Stop “Weekly household plan”?'], [BT, 'Stop “Garden shed plan”?'], [{ kind: 'schedule', from: 'Morning brief' }, 'Stop “Morning brief”?'], [{ kind: 'task', from: 'hub', label: 'context compression' }, 'Stop this task?'], [{ kind: 'consultation', from: 'beacon' }, 'Stop this task?']]) {
    const h = stopHarness({ origin });
    const p = h.f.busyStopPress(null);
    await Promise.resolve();
    assert.strictEqual(h.parts['#stop-task-ask-text'].textContent, want, JSON.stringify(origin));
    await h.click('stop-task-ask-keep'); await p;
  }
});

test('the Stop question is a dialog-guard layer: Back closes it as Keep working, and it leaves the guard when answered', async () => {
  const h = stopHarness({ origin: TASK });
  const p = h.f.busyStopPress(null);
  await Promise.resolve();
  assert.strictEqual(h.layers.length, 1, 'registered with the page\'s dialogGuard');
  assert.strictEqual(h.layers[0].el, h.dialog);
  assert.strictEqual(typeof h.layers[0].close, 'function', 'with a close of its own');
  h.layers[0].close();   // what the guard does on Back
  await p;
  assert.deepStrictEqual(h.calls.filter((c) => Array.isArray(c) && c[0] === 'api'), [], 'Back = Keep working: nothing stopped');
  assert.ok(!h.dialog.open, 'the dialog is closed');
  assert.strictEqual(h.layers.length, 0, 'the layer is gone');
  // answered by a button: also gone
  const g = stopHarness({ origin: TASK });
  const q = g.f.busyStopPress(null);
  await Promise.resolve();
  assert.strictEqual(g.layers.length, 1);
  await g.click('stop-task-ask-yes'); await q;
  assert.strictEqual(g.layers.length, 0);
  // the registration is in the page's code
  assert.match(js, /dialogGuard\.open\(d, \{ close: \(\) => \{ if \(d\._stAnswer\) d\._stAnswer\(false\);/);
  assert.match(js, /dialogGuard\.closed\(d\);\s*if \(d\.open\) d\.close\(\);/);
});

test('the working line in Simple is the words (a button to Tasks) and a red "Stop" button of at least 44 px at its end; normal mode keeps its text', () => {
  const src = cut('function paintBusyCard() {', '// A hub-started turn kept out of sight');
  assert.match(src, /busyCardEl\.append\(words, stop\)/, 'the Stop is the last part');
  assert.match(src, /stop\.className = 'chat-busy-stop'; stop\.textContent = 'Stop';/);
  assert.match(src, /if \(!simple\) busyCardEl\.textContent = busyWords;/);
  assert.match(html, /html\.mm-simple \.chat-busy-stop \{[^}]*min-height: 44px;[^}]*color: var\(--pill-failed\);[^}]*border: 1px solid var\(--pill-failed\)/);
  assert.match(html, /\.handoff-cards \.wo-row \.wo-stop \{ color: var\(--pill-failed\); border: 1px solid var\(--pill-failed\); \}/, 'the Working on panel\'s red');
  assert.match(js, /words\.addEventListener\('click'/);
});

// ── the phone's Stop question and working line: colours and layout ──
const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
test('the Stop question\'s red Stop is red text and a red border on the dialog\'s own background, at least 4.5 to 1 in the light and the dark look; existing variables only', () => {
  const rule = /html\.mm-simple #stop-task-ask \.btns button\.go \{([^}]*)\}/.exec(html);
  assert.ok(rule, 'the rule is there');
  assert.match(rule[1], /background: transparent;/);
  assert.match(rule[1], /color: var\(--tasks-fail-fg, var\(--error\)\);/);
  assert.match(rule[1], /border: 1px solid var\(--tasks-fail-fg, var\(--error\)\);/);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgb/.test(rule[1]), 'no literal colour in the rule');
  // the values it resolves to
  const dark = /html\.mm-simple \{([^}]*)\}/.exec(html)[1];
  const light = /html\.mm-simple\.mm-light \{([^}]*)\}/.exec(html)[1];
  const root = /:root \{([^}]*)\}/.exec(html)[1];
  const val = (block, name) => { const m = new RegExp(`${name}: (#[0-9a-fA-F]{6})`).exec(block); return m && m[1]; };
  const errorRed = val(root, '--error'), failFg = val(light, '--tasks-fail-fg');
  assert.ok(errorRed && failFg, 'both reds are defined');
  assert.ok(!val(dark, '--tasks-fail-fg'), 'the dark look has no --tasks-fail-fg, so the Stop uses --error there');
  assert.ok(ratio(errorRed, val(dark, '--bg-card')) >= 4.5, `dark: ${ratio(errorRed, val(dark, '--bg-card')).toFixed(2)}`);
  assert.ok(ratio(failFg, val(light, '--bg-card')) >= 4.5, `light: ${ratio(failFg, val(light, '--bg-card')).toFixed(2)}`);
  // the old look (dark ink on the red fill) was the problem: the base rule stays for the other dialogs
  assert.match(html, /dialog \.btns button\.go \{ background: var\(--error-fill\); color: var\(--on-error\); \}/);
});
test('the working line on the phone: Stop stays at the end of the line (no wrapping to its own row); a number and its unit are joined by a no-break space', () => {
  const card = /html\.mm-simple \.chat-busy-card:has\(\.chat-busy-stop\) \{([^}]*)\}/.exec(html)[1];
  assert.match(card, /display: flex;/);
  assert.match(card, /flex-wrap: nowrap;/);
  assert.doesNotMatch(card, /flex-wrap: wrap;/);
  assert.match(html, /html\.mm-simple \.chat-busy-words \{[^}]*flex: 0 1 auto; min-width: 0;/, 'the words wrap inside their own box');
  assert.match(html, /html\.mm-simple \.chat-busy-stop \{ flex: none;/, 'Stop never shrinks');
  const src = cut('function paintBusyCard() {', '// A hub-started turn kept out of sight');
  assert.match(src, /simple \? chatViewElapsed\(info\.since, Date\.now\(\)\)\.replace\(\/ \/g, '\\xa0'\) : chatViewElapsed\(info\.since, Date\.now\(\)\)/);
  assert.match(cut('function simpleThinkModel(', '// A hub-started prompt'), /t\.replace\(\/ \/g, '\\xa0'\)/);
});

// ── the wide layout keeps the 'Talking to' pill ──
test('the wide layout (700 px and up) shows the "Talking to" pill as the narrow layout does', () => {
  const a = html.indexOf('@media (min-width: 700px) {\n  html.mm-simple #for-you.fy-over');
  assert.ok(a > 0, 'the wide block');
  const b = html.indexOf('\n}\n', a);
  const wide = html.slice(a, b);
  assert.ok(!/\.st-pill[^{]*\{[^}]*display:\s*none/.test(wide), 'nothing hides the pill');
  assert.match(wide, /html\.mm-simple #simple-top \.st-pill \{ order: 6; flex: 1 1 100%; width: 100%; \}/, 'row 2, full width, as under 700px');
  assert.match(wide, /html\.mm-simple #simple-top \.st-mark, html\.mm-simple #simple-top \.st-avatar \{ display: none; \}/, 'the sidebar still has the brand and the person');
  const narrow = /@media \(max-width: 699px\) \{[\s\S]*?\n\}/.exec(html)[0];
  assert.match(narrow, /html\.mm-simple #simple-top \.st-pill \{ order: 6; flex: 1 1 100%; width: 100%; \}/);
});
