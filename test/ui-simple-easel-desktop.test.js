'use strict';
// Simple mode on the desktop page: lines that NAME the task. Live runs carry titles and hand-off ids (6th argument), the working line
// and the run line say '“<title>” for <Agent>', pressing either opens Tasks AT the task, "✓ Memory tidied" is not shown, and Stop
// is a button at the end of the working line (with a question first when a hub turn runs). Functions are cut out of app.js and run
// with stubs; the rest reads the source.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const V = require('../lib/ui-chat-view.js');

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
const nameOf = (n) => ({ beacon: 'Beacon', sam: 'Sam' }[n] || n);
const HAND = { kind: 'hand_off', from: 'beacon', label: 'Hand-off from Beacon: Weekly household plan', handOffId: 'ho-42' };

// ── 1. the 6th argument at every chatViewRunAdd call site ──
test('every live chatViewRunAdd call passes the chatViewRunKindOf result as the 6th argument', () => {
  const live = extract('soloRunLive');
  const calls = [...live.matchAll(/chatViewRunAdd\(([^;]*)\);/g)].map((m) => m[1]);
  assert.equal(calls.length, 2, 'a grown line and a new line');
  for (const c of calls) assert.match(c, /ts, turnId, k$/, c);
  assert.match(live, /const k = chatViewRunKindOf\(origin\);/);
  // outside the helper block there is no other call site
  const a = app.indexOf('// ── chat view helpers (begin) ──'), b = app.indexOf('// ── chat view helpers (end) ──');
  const outside = app.slice(0, a) + app.slice(b);
  assert.equal([...outside.matchAll(/chatViewRunAdd\(/g)].length, 2);
  // and the run it builds names the task
  const run = { role: 'hidden_run', ts: '2026-11-29T16:58:00Z', last_ts: '2026-11-29T16:58:00Z', turns: 0, kinds: [], content: '', live: true };
  const k = V.chatViewRunKindOf(HAND);
  V.chatViewRunAdd(run, k.kind, k.from, run.ts, 't1', k);
  assert.equal(V.chatViewTaskRunText(run, nameOf, ''), '“Weekly household plan” for Beacon');
  assert.equal(V.chatViewRunTarget(run), 'ho-42');
});

// ── 3 + 4. the run line ──
test('the run line in Simple: the helper words, no line when it has nothing to name, a press opens Tasks at the first hand-off', () => {
  const src = extract('soloRunLine');
  assert.match(src, /chatViewTaskRunText\(wrap\._run, agentDisplayName, ''\)/);
  assert.match(src, /wrap\.hidden = named == null/);
  assert.match(src, /chatViewTaskRunText\(wrap\._run, agentDisplayName, p\.when\)/, 'the time range is the page\'s own text');
  assert.match(src, /openTasksPanel\(chatViewRunTarget\(wrap\._run\)\)/);
  // the same words as the shared helper gives for the same run
  const run = { kinds: [{ kind: 'hand_off', from: 'beacon', n: 1, titles: ['Weekly household plan'], handOffs: ['ho-42'] }], turns: 1 };
  assert.equal(V.chatViewTaskRunText(run, nameOf, '11:58–11:59 AM'), '“Weekly household plan” for Beacon · 11:58–11:59 AM');
  assert.equal(V.chatViewTaskRunText({ kinds: [{ kind: 'other', n: 2 }], turns: 2 }, nameOf, ''), 'Background work');
  assert.equal(V.chatViewTaskRunText({ kinds: [], turns: 0 }, nameOf, ''), null);
  // normal mode keeps its words
  assert.match(src, /kindsEl\.textContent = p\.kinds; whenEl\.textContent = p\.when \? ` \\u00b7 \$\{p\.when\}` : '';/);
  assert.match(src, /head\.title = chatViewRunText\(wrap\._run, soloRunTime\)/);
});

// ── 2. the working line ──
test('the working line in Simple: the task words, then · and the elapsed time as today; otherwise today\'s words', () => {
  const card = extract('busyCardRefresh');
  assert.match(card, /simpleBusyLine\(chatViewTaskBusyText\(st\.origin, agentDisplayName\) \|\| st\.text, st\.since, Date\.now\(\), st\.waiting\)/);
  assert.match(card, /`⏳ \$\{st\.text\} · \$\{chatViewElapsed\(st\.since, Date\.now\(\)\)\}/, 'normal mode keeps its line');
  assert.match(extract('busyCardState'), /origin: run\.prog \? null : run\.origin/);
  const ctx = vm.createContext({ chatViewElapsed: V.chatViewElapsed });
  const line = vm.runInContext(extract('simpleBusyLine') + '; simpleBusyLine', ctx);
  const now = Date.now();
  // changed: the number and its unit are joined by a no-break space ('12\xa0min', '1\xa0h\xa05\xa0min') so the line never wraps between them
  const nb = (s) => s.replace(/ /g, '\xa0');
  assert.equal(line(V.chatViewTaskBusyText(HAND, nameOf), now - 12 * 60000, now, ''), `Working on “Weekly household plan” for Beacon · ${nb(V.chatViewElapsed(now - 12 * 60000, now))}`);
  assert.equal(line(V.chatViewTaskBusyText(HAND, nameOf), now - 12 * 60000, now, ''), 'Working on “Weekly household plan” for Beacon · 12\xa0min');
  assert.equal(line('x', now - 65 * 60000, now, ''), 'x · 1\xa0h\xa05\xa0min');
  assert.equal(line('x', now - 15000, now, ''), 'x · 15\xa0s');
  assert.equal(V.chatViewTaskBusyText({ kind: 'job_notice', jobName: 'x' }, nameOf), null, 'no title: today\'s text');
  assert.equal(line('Reading a job result: x', now - 60000, now, ''), `Reading a job result: x · ${nb(V.chatViewElapsed(now - 60000, now))}`);
});

// ── 4. Tasks opens at the task ──
test('Tasks opens at the task: the id comes from the origin, and openTasksPanel passes it as the focus', () => {
  const ctx = vm.createContext({});
  const idOf = vm.runInContext(extract('simpleTaskIdOf') + '; simpleTaskIdOf', ctx);
  assert.equal(idOf({ handOffId: 'ho-1', handOff: 'ho-2' }), 'ho-1');
  assert.equal(idOf({ handOff: 'ho-2' }), 'ho-2');
  assert.equal(idOf({ kind: 'schedule' }), null);
  assert.equal(idOf(null), null);
  // a scheduled task's own id (origin.taskId of a 'schedule' origin) when no hand-off id is there; a hand-off id still comes first
  assert.equal(idOf({ kind: 'schedule', taskId: 'sch-7' }), 'sch-7');
  assert.equal(idOf({ kind: 'schedule', taskId: 'sch-7', handOff: 'ho-2' }), 'ho-2');
  assert.equal(idOf({ kind: 'job_notice', taskId: 'sch-7' }), null, 'only a schedule origin carries a task id for Tasks');
  assert.equal(idOf({ kind: 'schedule', taskId: 5 }), null);
  const fill = extract('simpleBusyCardFill');
  assert.match(fill, /openTasksPanel\(simpleTaskIdOf\(el\._taskOrigin\)\)/);
  const open = extract('openTasksPanel');
  assert.match(open, /function openTasksPanel\(focus\)/);
  assert.match(open, /\.\.\.\(focusId \? \{ focus: focusId \} : \{\}\)/, 'TasksView.open gets focus only when there is an id');
  assert.match(open, /TasksView\.focus\(focusId\)/, 'an open panel moves to the task');
  // the other callers keep opening Tasks with no id
  assert.match(app, /tasksBtn\.addEventListener\('click', \(\) => \{ openTasksPanel\(\); \}\)/);
});

// ── 5. no "✓ Memory tidied" in Simple ──
test('Simple: no "✓ Memory tidied" (reloaded or live), the live tidy turn is not counted into a run', () => {
  const tidy = extract('foldRenderHistoryTidy');
  const drawn = []; const parent = { kids: [], appendChild(x) { this.kids.push(x); } };
  const make = (on) => vm.runInContext(tidy + '; foldRenderHistoryTidy', vm.createContext({ simpleOn: () => on, document: { createElement: () => ({}) } }));
  make(true)((k, o) => drawn.push(k), { indexes: [3, 4], text: '✓ Memory tidied' }, parent);
  assert.deepEqual(drawn, [3, 4], 'its prompt and reply are still kept out of sight');
  assert.equal(parent.kids.length, 0, 'Simple: no line');
  make(false)((k, o) => drawn.push(k), { indexes: [5], text: '✓ Memory tidied, fresh session started' }, parent);
  assert.equal(parent.kids.length, 1);
  assert.equal(parent.kids[0].textContent, '✓ Memory tidied, fresh session started', 'normal mode keeps it');
  // live end: the banner goes, no done line
  const end = extract('onCompactionEnd');
  assert.match(end, /else if \(typeof simpleOn === 'function' && simpleOn\(\)\) \{[\s\S]*?data-compaction="run"[\s\S]*?compactionDone = null;/);
  const bannerOrder = end.indexOf('else if (typeof simpleOn'), normal = end.indexOf("settleCompactionNotice(chat, ev.reset ? '✓ Memory tidied");
  assert.ok(bannerOrder > 0 && normal > bannerOrder, 'normal mode still settles the banner to the ✓ line');
  // the tidy turn (confirm: lib/sdk-chat.js posts origin { kind: 'task', label: 'context compression' }) is not counted live in Simple
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8'), /origin: \{ kind: 'task', from: 'hub', label: 'context compression'/);
  assert.match(app, /if \(hubMain && !dup && !\(simpleNow && foldIsTidyOrigin\(ev\.origin\)\)\) \{ if \(simpleNow\) runLater = \[ev\.origin, ev\.startedAt, ev\.turnId\]; else soloRunLive\(chat, ev\.origin, ev\.startedAt, ev\.turnId\); \}/);
  // Simple: the run line is drawn when the turn ends (one line while it runs: the working line), its range to the turn's end
  assert.match(app, /if \(t\.runLater && typeof simpleOn === 'function' && simpleOn\(\) && chatViewGet\(localStorage\) === 'main'\) \{\s*try \{ soloRunLive\(chat, t\.runLater\[0\], t\.runLater\[1\], t\.runLater\[2\], ev\.endedAt \|\| new Date\(\)\.toISOString\(\)\); \}/);
  assert.equal(vm.runInContext(extract('foldIsTidyOrigin') + '; foldIsTidyOrigin', vm.createContext({}))({ kind: 'task', label: 'context compression' }), true);
  // the "Tidying its memory" state while it runs is untouched
  assert.match(app, /Tidying its memory|tidying/i);
});

// ── 6. Stop on the working line ──
function fakeDom() {
  const doc = { activeElement: null, listeners: {}, body: null,
    createElement(tag) {
      const e = { tag, children: [], attrs: {}, listeners: {}, textContent: '', className: '', id: '', isConnected: true,
        setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); return c; },
        addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, remove() { this.removed = true; }, focus() { doc.activeElement = this; } };
      return e;
    },
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); } };
  doc.body = doc.createElement('body');
  return doc;
}
const walk = (e, out = []) => { out.push(e); for (const c of e.children) walk(c, out); return out; };

test('the Stop question: "Keep working" first and focused, then a red Stop; Escape keeps working; no window.confirm', async () => {
  const doc = fakeDom();
  // the page's dialog guard: Escape reaches the layer's close (Keep working); the layer leaves the guard when it closes
  const layers = [];
  const dialogGuard = { open: (el, opts) => layers.push({ el, close: opts && opts.close }), closed: (el) => { const i = layers.findIndex((l) => l.el === el); if (i >= 0) layers.splice(i, 1); } };
  const ask = vm.runInContext(extract('simpleStopAsk') + '; simpleStopAsk', vm.createContext({ document: doc, dialogGuard }));
  const first = ask('Stop “Weekly household plan”?');
  const all = walk(doc.body);
  const btns = all.filter((e) => e.tag === 'button');
  assert.deepEqual(btns.map((b) => b.textContent), ['Keep working', 'Stop'], 'order');
  assert.equal(doc.activeElement, btns[0], 'Keep working has the focus');
  assert.equal(all.find((e) => e.className === 'ssa-q').textContent, 'Stop “Weekly household plan”?');
  assert.equal(all.find((e) => e.attrs.role === 'alertdialog').attrs['aria-modal'], 'true');
  assert.equal(layers.length, 1, 'the question is a dialog-guard layer (Escape, Tab kept inside, focus returned)');
  layers[0].close();   // what the guard does on Escape
  assert.equal(await first, false, 'Escape = Keep working');
  assert.equal(layers.length, 0, 'the layer left the guard');
  assert.equal((doc.listeners.keydown || []).length, 0, 'no key listener of its own');
  const second = ask('Stop this task?');
  walk(doc.body).filter((e) => e.tag === 'button')[3].listeners.click[0]();   // the second dialog's Stop (children of the first are kept in the fake body)
  assert.equal(await second, true);
  assert.doesNotMatch(extract('simpleStopAsk') + extract('simpleStopPress'), /\bconfirm\(/, 'an in-page dialog, not window.confirm');
});

test('Stop: the person\'s own turn stops at once; a hub turn asks first (title, or "Stop this task?"); same cancelRequest either way', async () => {
  const asked = []; const stopped = [];
  let answer = true;
  const chats = { c1: { id: 'c1', agent: 'helper' } };
  const busyRun = {};
  const turnIds = [];   // the turn id cancelRequest was given with each stop
  // a confirmed stop bound to a turn goes through stopAgentTurn (then this page's cancelLocal); the rest through cancelRequest
  const ctx = vm.createContext({ chats, busyRun, chatViewTaskTitle: V.chatViewTaskTitle, cancelRequest: (id, turnId) => { stopped.push(id); turnIds.push(turnId); },
    stopAgentTurn: (agent, turnId) => { stopped.push('c1'); turnIds.push(turnId); return Promise.resolve({ json: async () => ({ ok: true, stopped: true }) }); }, cancelLocal() {},
    simpleStopAsk: async (w) => { asked.push(w); return answer; } });
  const press = vm.runInContext(extract('simpleStopTurn') + extract('simpleStopPress') + '; simpleStopPress', ctx);
  // own turn: this page streams it
  chats.c1.controller = {};
  busyRun.helper = { own: false, origin: HAND, turnId: 'tn-1' };
  await press('c1');
  assert.deepEqual(stopped, ['c1']); assert.deepEqual(asked, []);
  assert.deepEqual(turnIds, [undefined], 'the person\'s own turn stops at once, with no turn id');
  // own turn without a stream of this page (own flag)
  delete chats.c1.controller; busyRun.helper = { own: true, origin: { kind: 'user' }, turnId: 'tn-2' };
  await press('c1');
  assert.deepEqual(stopped, ['c1', 'c1']); assert.deepEqual(asked, []);
  // changed from before: no run known at all and no stream of this page is NOT positively the person's own, so it asks (it used to stop at once)
  delete busyRun.helper;
  await press('c1');
  assert.deepEqual(asked, ['Stop this task?']); assert.equal(stopped.length, 3);
  assert.equal(turnIds[2], undefined, 'no turn known: the stop names none');
  // a hand-off with a title
  busyRun.helper = { own: false, origin: HAND, turnId: 'tn-3' };
  await press('c1');
  assert.deepEqual(asked, ['Stop this task?', 'Stop “Weekly household plan”?']); assert.equal(stopped.length, 4);
  assert.equal(turnIds[3], undefined, 'a plain stop of the agent (cancelRequest), as the header Stop');
  // a hub turn with no title; Keep working does not stop
  busyRun.helper = { own: false, origin: { kind: 'task', from: 'hub', label: 'context compression' } };
  answer = false;
  await press('c1');
  assert.equal(asked[2], 'Stop this task?'); assert.equal(stopped.length, 4, 'Keep working: nothing stopped');
  // a consultation, a schedule and a job notice are hub turns too
  answer = true;
  for (const kind of ['consultation', 'schedule', 'job_notice']) { busyRun.helper = { own: false, origin: { kind, from: 'sam' } }; await press('c1'); }
  assert.equal(asked.length, 6); assert.equal(stopped.length, 7);
  // the endpoint cancelRequest uses
  assert.match(extract('stopAgentTurn'), /fetch\('\/api\/chat\/stop', \{[^}]*method: 'POST'/s);
  assert.match(extract('cancelRequest'), /stopAgentTurn\(chat\.agent\);/);
});

test('the Stop is a button at the end of the working line (busy card and Working… box) and the top one steps aside', () => {
  assert.match(extract('simpleBusyCardFill'), /el\.appendChild\(simpleStopButton\(chat\.id\)\)/);
  assert.match(extract('simpleStopButton'), /b\.textContent = 'Stop'/);
  assert.match(extract('simpleThinkBox'), /box\.querySelector \? box\.querySelector\('\.st-head'\) : null;\s*if \(hd\) hd\.appendChild\(simpleStopButton\(/);
  assert.match(extract('simpleStopSync'), /classList\.toggle\('simple-stop-moved'/);
  assert.match(extract('busyCardRefresh'), /if \(simple\) simpleStopSync\(chat\.id\)/);
  // red like the Working on panel's Stop, hidden top control, the Keep-working-first dialog
  assert.match(html, /html\.mm-simple \.simple-stop \{[^}]*color: var\(--error\); border: 1px solid var\(--error\)/);
  assert.match(html, /\.handoff-cards \.wo-row \.wo-stop \{ color: var\(--error\); border: 1px solid var\(--error\)/);
  assert.match(html, /html\.mm-simple \.chat-actions \.simple-stop-moved \{ display: none !important/);
  assert.match(html, /html\.mm-simple \.simple-stop-ask \.ssa-stop \{ color: var\(--error\)/);
  // normal mode: the Stop control and the busy card are untouched (the Simple code is behind simpleOn)
  assert.match(extract('simpleStopSync'), /if \(!simpleOn\(\)\) return;/);
  assert.match(extract('busyCardRefresh'), /else if \(el\.textContent !== text\) el\.textContent = text;/);
});

// ── 7. a confirmed Stop with no known turn id; what the page does with the answer ──
// A press with no known turn id sends minAgeMs (the time since the press); the hub then stops nothing that began after the press.
// The page changes its own state only for { ok: true }, and never aborts a stream it started meanwhile.
function stopWorld(reply, opts = {}) {
  const chats = { c1: { id: 'c1', agent: 'helper' } };
  const busyRun = { helper: opts.run || { own: false, origin: HAND } };
  const calls = []; const locals = [];
  let release; let ticks = 0;
  const ctx = vm.createContext({ chats, busyRun, chatViewTaskTitle: V.chatViewTaskTitle, cancelRequest() { throw new Error('a hub turn does not use cancelRequest'); },
    performance: { now: () => (ticks += 250) },   // each reading is 250 ms after the one before
    stopAgentTurn: (agent, turnId, minAgeMs) => { calls.push([agent, turnId, minAgeMs]); if (opts.during) opts.during(chats); return reply === 'throw' ? Promise.reject(new Error('offline')) : Promise.resolve(reply); },
    cancelLocal: (id) => locals.push(id), simpleStopAsk: () => new Promise((r) => { release = r; }) });
  const press = vm.runInContext(extract('simpleStopTurn') + extract('simpleStopPress') + '; simpleStopPress', ctx);
  return { chats, calls, locals, press, release: (v) => release(v) };
}
const said = (o) => ({ json: async () => o });

test('the Stop question: Keep working shows a focus ring when the question opens (not only :focus-visible)', () => {
  assert.match(html, /html\.mm-simple \.simple-stop-ask \.ssa-actions button:focus, html\.mm-simple \.simple-stop-ask \.ssa-actions button:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/);
});
