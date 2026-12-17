'use strict';
// The Working line at the top of the Teams view (desktop) and the rule that a hub-started turn never opens a tab.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const L = require('../lib/ui-active-agents');

const APP = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function fnSource(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is in app.js`);
  let depth = 0, i = src.indexOf('{', start);
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(start, i + 1);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
function world(extra = {}) {
  const ctx = vm.createContext({ hubEsc: esc, Map, Date, Object, Array, Number, String, Math, ...extra });
  const names = ['capName', 'activeLine', 'activeIsWorker', 'activeBusyFrom', 'teamsWorkingLineHtml', 'teamsWorkingHtml'];
  vm.runInContext('let teamsWorkingExpanded = false;\n' + names.map(n => fnSource(APP, n)).join('\n') + '\nthis.api = { activeLine, teamsWorkingLineHtml, teamsWorkingHtml, setExpanded(v) { teamsWorkingExpanded = v; } };', ctx);
  return ctx.api;
}
const busy = (...names) => Object.fromEntries(names.map((n, i) => [n, 1000 + i]));

test('activeLine: ordered by shown name, rest count is the +N, max defaults to 3, label falls back to the name', () => {
  const lbl = { hazel: 'Hazel', birch: 'Birch', ash: 'Ash', cedar: 'Cedar', owner: 'Maestro' };
  const line = L.activeLine(busy('hazel', 'owner', 'birch', 'ash', 'cedar'), n => lbl[n], 3);
  assert.deepStrictEqual(line.shown.map(x => x.label), ['Ash', 'Birch', 'Cedar']);
  assert.deepStrictEqual(line.rest.map(x => x.label), ['Hazel', 'Maestro']);
  assert.strictEqual(line.count, 5);
  assert.strictEqual(L.activeLine(busy('a', 'b', 'c', 'd', 'e')).shown.length, 3, 'max defaults to 3');
  assert.strictEqual(L.activeLine(busy('a', 'b', 'c', 'd', 'e'), null, 0).shown.length, 3);
  const fb = L.activeLine(busy('hazel', 'birch'), n => (n === 'hazel' ? '' : null));
  assert.deepStrictEqual(fb.shown.map(x => x.label), ['birch', 'hazel'], 'an empty or missing label falls back to the name');
  assert.deepStrictEqual(L.activeLine({}, n => n), { count: 0, shown: [], rest: [] });
  assert.strictEqual(L.activeLine(null).count, 0);
});

test('the app.js copy of activeLine behaves like the library one', () => {
  const api = world();
  const a = JSON.parse(JSON.stringify(api.activeLine(busy('owner', 'hazel', 'birch', 'ash'), n => n.toUpperCase(), 2)));
  assert.deepStrictEqual(a, JSON.parse(JSON.stringify(L.activeLine(busy('owner', 'hazel', 'birch', 'ash'), n => n.toUpperCase(), 2))));
});

test('teamsWorkingLineHtml: nobody busy gives no element at all', () => {
  const api = world();
  assert.strictEqual(api.teamsWorkingLineHtml(L.activeLine({}, n => n, 3), false), '');
  assert.strictEqual(api.teamsWorkingLineHtml(null, false), '');
});

test('teamsWorkingLineHtml: collapsed shows three names and "+2" with its aria-label', () => {
  const api = world();
  const lbl = { hazel: 'Hazel', birch: 'Birch', ash: 'Ash', cedar: 'Cedar', owner: 'Maestro' };
  const html = api.teamsWorkingLineHtml(api.activeLine(busy('hazel', 'owner', 'birch', 'ash', 'cedar'), n => lbl[n], 3), false);
  assert.match(html, /^<div class="teams-working"><span class="teams-working-lead">⚡ Working:<\/span> /);
  assert.deepStrictEqual([...html.matchAll(/data-working-agent="([^"]+)"/g)].map(m => m[1]), ['ash', 'birch', 'cedar']);
  assert.match(html, /<button type="button" class="teams-working-more" data-working-more aria-expanded="false" aria-label="Show 2 more working agents">\+2<\/button>/);
  assert.match(html, /Ash<\/button>, <button[^>]*>Birch<\/button>, <button[^>]*>Cedar<\/button> <button/);
  assert.doesNotMatch(html, /Hazel|Maestro/);
});

test('teamsWorkingLineHtml: expanded shows every name and the button reads "less"', () => {
  const api = world();
  const html = api.teamsWorkingLineHtml(api.activeLine(busy('hazel', 'birch', 'ash', 'cedar', 'owner'), n => n, 3), true);
  assert.strictEqual([...html.matchAll(/data-working-agent=/g)].length, 5);
  assert.match(html, /class="teams-working is-expanded"/);
  assert.match(html, /aria-label="Show fewer">less<\/button>/);
  assert.doesNotMatch(html, /\+2/);
});

test('teamsWorkingLineHtml: three or fewer busy has no "+N" button even when expanded', () => {
  const api = world();
  for (const exp of [false, true]) {
    const html = api.teamsWorkingLineHtml(api.activeLine(busy('ash', 'birch'), n => n, 3), exp);
    assert.match(html, /data-working-agent="ash"/);
    assert.doesNotMatch(html, /data-working-more/);
  }
});

test('teamsWorkingLineHtml: names and agent ids are escaped', () => {
  const api = world();
  const html = api.teamsWorkingLineHtml({ count: 1, shown: [{ name: 'a"b<i>', label: '<b>Hazel</b> & "co"' }], rest: [] }, false);
  assert.ok(!html.includes('<b>') && !html.includes('<i>'));
  assert.match(html, /data-working-agent="a&quot;b&lt;i&gt;"/);
  assert.match(html, /&lt;b&gt;Hazel&lt;\/b&gt; &amp; &quot;co&quot;/);
});

test('teamsWorkingHtml: uses the status map and the local streaming map for the agents this person sees, display || capName(name), as the Teams rows', () => {
  const agentStatus = { hazel: { busy: true, busySince: '2026-11-28T10:00:00Z' }, ash: { busy: false }, 'tw-1': { busy: true, worker: true, parent: 'birch', busySince: '2026-11-28T10:00:01Z' }, stranger: { busy: true } };
  const localBusy = new Map([['cedar', '2026-11-28T10:00:02Z']]);
  const AGENTS = [{ name: 'owner', display: 'Maestro' }, { name: 'hazel', display: 'Hazel' }, { name: 'birch' }, { name: 'ash' }, { name: 'cedar', display: 'Cedar' }];
  const api = world({ AGENTS, agentStatus, localBusy });
  const html = api.teamsWorkingHtml();
  assert.deepStrictEqual([...html.matchAll(/data-working-agent="([^"]+)"/g)].map(m => m[1]), ['birch', 'cedar', 'hazel'], 'a worker counts for its parent; an unseen agent and an idle one do not');
  assert.doesNotMatch(html, /data-working-more/);
  assert.strictEqual(world({ AGENTS, agentStatus: {}, localBusy: new Map() }).teamsWorkingHtml(), '', 'nobody busy: no line');
  assert.strictEqual(world({ AGENTS: [], agentStatus, localBusy }).teamsWorkingHtml(), '');
});

test('renderTeams puts the line first, and a click on a name / "+N" is handled in teamsClick', () => {
  const r = fnSource(APP, 'renderTeams');
  assert.match(r, /let h = typeof teamsWorkingHtml === 'function' \? teamsWorkingHtml\(\) : '';/);
  const c = fnSource(APP, 'teamsClick');
  assert.match(c, /\[data-working-more\][\s\S]{0,120}teamsWorkingExpanded = !teamsWorkingExpanded; renderTeams\(\)/);
  assert.match(c, /\[data-working-agent\][\s\S]{0,120}teamsWorkingOpen\(/);
  const open = fnSource(APP, 'teamsWorkingOpen');
  assert.match(open, /startSoloChat\(name,/);
  assert.match(open, /scrollIntoView\(\{ block: 'nearest' \}\)/);
  assert.match(fnSource(APP, 'teamsFlashRow'), /teams-row-flash/);
  assert.match(fnSource(APP, 'teamsFlashRow'), /1600/);
});

test('the All agents list code is untouched by the line', () => {
  assert.doesNotMatch(fnSource(APP, 'paintActiveSection'), /teamsWorking|activeLine/);
});

test('CSS: the line is one small dim line with names in the text colour; the flash has a reduced-motion form', () => {
  assert.match(INDEX, /\.teams-working \{[^}]*font-size: 0\.7rem[^}]*color: var\(--text-dim\)[^}]*white-space: nowrap/);
  assert.match(INDEX, /\.teams-working \.teams-working-name \{ color: var\(--text\); text-decoration: underline;/, 'names are underlined, so they read as pressable (Easel)');
  assert.match(INDEX, /\.teams-working\.is-expanded \{ white-space: normal/);
  assert.match(INDEX, /\.teams-row\.teams-row-flash \{[^}]*animation: teams-row-flash 1\.6s/);
  assert.match(INDEX, /prefers-reduced-motion: reduce\) \{ \.teams-row\.teams-row-flash \{ animation: none;/);
});

// ── a hub-started turn never opens a tab ──
test('onHubTurnStart: no HUB_AUTO_OPEN, no background open, nothing opens for job_notice / job_report / schedule', async () => {
  assert.doesNotMatch(APP, /HUB_AUTO_OPEN/);
  assert.strictEqual((APP.match(/\{ background: true \}\)/g) || []).length, 0, 'no background open anywhere (a marked reply shows a notice instead)');
  const src = fnSource(APP, 'onHubTurnStart');
  assert.match(src, /if \(!chat\) return;   \/\/ a hub-started turn never opens a tab/);
  assert.doesNotMatch(src, /startSoloChat/);
  for (const kind of ['job_notice', 'job_report', 'schedule', 'consultation']) {
    let opened = 0, live = null;
    const ctx = vm.createContext({
      activeTurnStart() {}, openTurns: {}, busyRun: {}, chatViewIsHubOrigin: () => true, hubTurns: {}, hubOriginLabel: () => 'x', Date, Promise,
      setAgentLive: (a, p) => { live = p; }, findSoloChat: () => null, startSoloChat: () => { opened++; return 'chat-1'; }, chats: {}, AGENTS: [{ name: 'hazel' }],
    });
    vm.runInContext('async ' + src + '\nthis.f = onHubTurnStart;', ctx);
    await ctx.f({ turnId: 't1', agent: 'hazel', origin: { kind }, startedAt: '2026-11-28T10:00:00Z' });
    assert.strictEqual(opened, 0, `${kind} opens nothing`);
    assert.strictEqual(live && live.busy, true, 'the agent row still shows busy');
  }
});

test('the sidebar chip counts only agents this person sees, so it agrees with the Working line (Easel)', () => {
  const src = fnSource(APP, 'paintAgentsWorking');
  assert.match(src, /const seen = new Set\(AGENTS\.map\(a => a\.name\)\); split\.agents = split\.agents\.filter\(n => seen\.has\(n\)\);/);
  assert.ok(src.indexOf('split.agents.filter') < src.indexOf('busyChipLabel(split'), 'filtered before the label is made');
});
