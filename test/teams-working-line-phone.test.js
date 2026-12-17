'use strict';
// The phone page's "⚡ Working: Birch, Hazel, Maestro +2" line at the top of the Teams view (normal Teams list and Simple's Teams list).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const js = read('mobile.js');
const html = read('mobile.html');
const hubTeams = require('../lib/ui-teams.js');
const lib = require('../lib/ui-active-agents.js');
const slice = (a, b) => { const i = js.indexOf(a), j = js.indexOf(b, i + a.length); assert.ok(i >= 0 && j > i, a + ' .. ' + b); return js.slice(i, j); };
const fnSource = (name) => {
  const i = js.search(new RegExp('function ' + name + '\\('));
  assert.ok(i >= 0, name);
  let depth = 0; let j = js.indexOf('{', i);
  for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}') { depth--; if (!depth) break; } }
  return js.slice(i, j + 1);
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = (names, vals, src) => new Function(...names, src)(...vals);

const AGENTS = [
  { name: 'owner', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', display: 'Hazel', category: 'primary' },
  { name: 'birch', display: 'Birch', category: 'specialist', reportsTo: 'owner' },
  { name: 'ash', display: 'Ash', category: 'specialist', reportsTo: 'owner' },
  { name: 'cedar', display: 'Cedar <i>', category: 'specialist' },
];
const busyOf = (...ns) => Object.fromEntries(ns.map((n, i) => [n, 1000 + i]));

// the pure helper + the label glue, on a page whose busy map and agents are the arguments
function line(busy, expanded, agents) {
  const src = 'let teamsWorkExpanded = ' + !!expanded + ';\n' + fnSource('teamsWorkingLineHtml') + '\n' + fnSource('teamsWorkingNow') + '\nreturn teamsWorkingNow();';
  return run(['esc', 'agents', 'activeBusyNow', 'activeLine'], [esc, agents || AGENTS, () => busy, lib.activeLine], src);
}

test('the phone copy of activeLine is in the shared helper block (the copy test pins it byte for byte)', () => {
  const a = js.indexOf('// ── active agents helpers (begin) ──'), b = js.indexOf('// ── active agents helpers (end) ──');
  assert.ok(a > 0 && b > a);
  assert.ok(js.slice(a, b).includes('function activeLine(busy, labelOf, max) {'));
  assert.ok(js.slice(a, b).indexOf('function activeTitle(') < js.slice(a, b).indexOf('function activeLine('), 'right after activeTitle');
});

test('nobody busy: no line at all (an empty string, no element)', () => {
  assert.strictEqual(line({}, false), '');
  assert.strictEqual(line({}, true), '');
});

test('five busy: three names by shown name, "+2" with its label; the names are buttons with data-working-agent', () => {
  const h = line(busyOf('owner', 'hazel', 'birch', 'ash', 'cedar'), false);
  assert.ok(h.startsWith('<div class="tm-working" data-working-line>'));
  assert.ok(h.includes('⚡ Working:'));
  const shown = [...h.matchAll(/data-working-agent="([^"]+)">([^<]*)</g)].map((m) => m[2]);
  assert.deepStrictEqual(shown, ['Ash', 'Birch', 'Cedar &lt;i&gt;'], 'ordered by the shown name, three of them');
  assert.deepStrictEqual([...h.matchAll(/data-working-agent="([^"]+)"/g)].map((m) => m[1]), ['ash', 'birch', 'cedar']);
  assert.match(h, /<button type="button" class="tm-working-more" data-working-more aria-label="Show 2 more working agents">\+2<\/button>/);
  assert.ok(!h.includes('less'));
  assert.strictEqual((h.match(/<button/g) || []).length, 4);
  assert.ok(h.includes('</button>, <button'), 'names are separated by ", "');
});

test('expanded: every name shows, the button reads "less" (Show fewer), the line may wrap', () => {
  const h = line(busyOf('owner', 'hazel', 'birch', 'ash', 'cedar'), true);
  assert.deepStrictEqual([...h.matchAll(/data-working-agent="([^"]+)"/g)].map((m) => m[1]), ['ash', 'birch', 'cedar', 'hazel', 'owner']);
  assert.match(h, /class="tm-working-more" data-working-more aria-label="Show fewer">less<\/button>/);
  assert.ok(!/\+\d/.test(h));
  assert.ok(h.startsWith('<div class="tm-working open"'));
});

test('three or fewer busy: no +N button, expanded or not', () => {
  for (const ex of [false, true]) {
    const h = line(busyOf('owner', 'hazel', 'birch'), ex);
    assert.ok(!h.includes('data-working-more'));
    assert.strictEqual((h.match(/data-working-agent=/g) || []).length, 3);
    assert.ok(!h.includes(' open'));
  }
});

test('names are escaped (the shown name and the data attribute); an agent with no display shows its name', () => {
  const h = line(busyOf('x"y', 'owner'), false, [{ name: 'x"y', display: '<script>' }, { name: 'owner' }]);
  assert.ok(!h.includes('<script>'));
  assert.ok(h.includes('data-working-agent="x&quot;y">&lt;script&gt;<'));
  assert.ok(h.includes('data-working-agent="owner">owner<'));
});

// ── the Teams list ──
function teamsList(busy) {
  const names = ['esc', 'hubTeams', 'window', 'isAdmin', 'agents', 'live', 'unread', 'statusKnown', 'isBusy', 'busyText', 'shortModel', 'workingFilter', 'AgentDot', 'bgStateOf', 'bgCountOf', 'loadJson', 'saveJson', 'localStorage', 'document', 'screen', 'renderAgents', 'renderBgChip', 'buildingTeam', 'activeBusyNow', 'activeLine', 'modelWords'];
  const vals = [esc, hubTeams, { hubTeams }, () => true, AGENTS, {}, {}, true, () => false, () => '', (m) => String(m), false, require('../lib/ui-agent-dot.js'), () => 'free', () => 0,
    (k, d) => d, () => {}, { getItem: () => null, setItem() {} }, { querySelectorAll: () => [] }, 'agents', () => {}, () => {}, () => false, () => busy, lib.activeLine, (a) => String(a.model)];
  const src = slice('// ── Teams view of the agent list', '// One row of the agent list') + '\n' + slice('function agentRowHtml(', '// The Active section at the top') + '\nreturn teamsListHtml();';
  return run(names, vals, src);
}

test('teamsListHtml (normal phone view) has no Working line: the working chip above the switch already names who works (Easel); rows unchanged', () => {
  const idle = teamsList({});
  const busy = teamsList(busyOf('owner', 'hazel', 'birch', 'ash'));
  assert.ok(!idle.includes('tm-working'));
  assert.ok(!busy.includes('tm-working'), 'no second "working" line under the chip');
  assert.strictEqual((busy.match(/class="agent-row/g) || []).length, (idle.match(/class="agent-row/g) || []).length, 'no duplicated agent rows');
  assert.match(html, /html\.mm-simple #working-chip/, 'Simple hides the working chip');
  assert.match(js, /function simpleTeamsFill[\s\S]{0,800}simpleWorkingEl\(\)/, 'so Simple\'s Teams list carries the line');
});

test('the phone list click handler: +N / less toggles and redraws the list, a name opens that chat (before the row handler)', () => {
  const h = slice("$('agents-list').addEventListener('click', (e) => {", "$('bg-chip')?.addEventListener");
  assert.match(h, /closest\('\[data-working-more\]'\)[\s\S]*teamsWorkExpanded = !teamsWorkExpanded; renderAgents\(\); return;/);
  assert.match(h, /closest\('\[data-working-agent\]'\)[\s\S]*navigate\('chat', wa\.dataset\.workingAgent\)/);
  assert.ok(h.indexOf('data-working-agent') < h.indexOf("closest('.agent-row')"));
  assert.match(h, /if \(r\) navigate\('chat', r\.dataset\.agent\);/, 'a row opens its chat the same way');
});

test('the All view and its Active section do not draw the line', () => {
  const r = slice('function renderAgents() {', 'function updateDots()');
  assert.ok(!/teamsWorking|tm-working/.test(r));
  assert.ok(!/teamsWorking|tm-working/.test(slice('// The Active section at the top', 'function activeBusyNow()')));
});

// ── Simple's Teams list ──
function simplePage(busy, over) {
  const calls = [];
  const state = { teamsWorkExpanded: false };
  const fake = (h) => { const el = { outerHTML: h, handlers: {}, addEventListener(t, f) { el.handlers[t] = f; } }; return el; };
  const doc = {
    createElement: () => { const d = { set innerHTML(v) { d.firstChild = fake(v); } }; return d; },
    getElementById: () => over && over.sheet || null,
  };
  const names = ['esc', 'agents', 'activeBusyNow', 'activeLine', 'document', 'navigate', 'current', 'screen', 'simpleAgentListsRepaint'];
  const vals = [esc, AGENTS, () => busy, lib.activeLine, doc, (...a) => calls.push(['navigate', ...a]), 'hazel', 'agents', () => calls.push(['repaint'])];
  const src = 'let teamsWorkExpanded = false;\n' + fnSource('teamsWorkingLineHtml') + '\n' + fnSource('teamsWorkingNow') + '\n' + fnSource('simpleWorkingEl') +
    '\nreturn { simpleWorkingEl, expanded: () => teamsWorkExpanded };';
  return { api: run(names, vals, src), calls, state };
}
const target = (attr, val) => ({ closest: (sel) => (sel.includes(attr) ? { dataset: { workingAgent: val } } : null) });

test('simpleWorkingEl: nothing when idle; the line when busy; a tap on a name closes the sheet and opens that chat; +N repaints the lists', () => {
  assert.strictEqual(simplePage({}).api.simpleWorkingEl(), null);
  let closed = 0;
  const p = simplePage(busyOf('owner', 'hazel', 'birch', 'ash'), { sheet: { open: true, close: () => { closed++; } } });
  const el = p.api.simpleWorkingEl();
  assert.ok(el.outerHTML.startsWith('<div class="tm-working" data-working-line>'));
  assert.ok(el.outerHTML.includes('aria-label="Show 1 more working agents"'));
  el.handlers.click({ target: target('data-working-agent', 'birch') });
  assert.strictEqual(closed, 1);
  assert.deepStrictEqual(p.calls, [['navigate', 'chat', 'birch']]);
  el.handlers.click({ target: { closest: (sel) => (sel.includes('data-working-more') ? {} : null) } });
  assert.strictEqual(p.api.expanded(), true);
  assert.deepStrictEqual(p.calls[1], ['repaint']);
  el.handlers.click({ target: { closest: () => null } });
  assert.strictEqual(p.calls.length, 2, 'a tap beside the buttons does nothing');
});

test('simpleTeamsFill draws the line first, before the first section; a status change repaints it in place', () => {
  const f = fnSource('simpleTeamsFill');
  assert.ok(f.indexOf('simpleWorkingEl()') > 0 && f.indexOf('simpleWorkingEl()') < f.indexOf('for (const s of m.secs)'));
  assert.match(f, /if \(wl\) list\.appendChild\(wl\);/);
  const d = fnSource('simpleDotsIn');
  assert.match(d, /teamsView\(\) === 'teams'\) \{[^\n]*\n\s*simpleWorkingPaint\(box\);/);
  assert.match(fnSource('simpleWorkingPaint'), /old\.replaceWith\(next\)/);
});

// ── the look ──
test('mobile.html: the line is small, dim, borderless, one line when collapsed; the buttons are at least 32px tall and use the theme variables', () => {
  const rule = (sel) => { const i = html.indexOf(sel + ' {'); assert.ok(i >= 0, sel); return html.slice(i, html.indexOf('}', i)); };
  const line1 = rule('.tm-working, .sa-list .tm-working');
  assert.match(line1, /flex-wrap: nowrap/);
  assert.match(line1, /white-space: nowrap/);
  assert.match(line1, /font-size: 12px/);
  assert.match(line1, /color: var\(--text-dim\)/);
  assert.match(line1, /border: 0/);
  assert.match(rule('.tm-working.open'), /flex-wrap: wrap/);
  const names = rule('.tm-working-name, .tm-working-more');
  assert.match(names, /min-height: 32px/);
  assert.match(names, /color: var\(--text\)/);
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(line1 + names));
});
